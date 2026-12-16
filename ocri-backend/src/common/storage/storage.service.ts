import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { extname } from 'path';

const CONTENT_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

/**
 * Almacenamiento de documentos en OBS/S3 de Huawei. Es el ÚNICO almacén.
 *
 * Antes este servicio degradaba a disco local cuando faltaban credenciales y
 * además se tragaba los errores de red (log warning y continuaba). Ese
 * comportamiento era peligroso por partida doble:
 *
 *  1. Sin credenciales, `enabled()` devolvía false y la aplicación arrancaba
 *     "con normalidad" escribiendo en el volumen del contenedor. Nadie se
 *     enteraba salvo por el healthcheck, y un despliegue mal configurado
 *     parecía sano mientras accumulates meses de documentos en un disco que
 *     no es un respaldo.
 *  2. Cuando un PUT fallaba, el error se silenciaba y el llamaba guardaba
 *     igualmente la fila en `documents`. Quedaba un documento que la base
 *     promete y que en el bucket nunca existió.
 *
 * Ahora las credenciales son obligatorias (se valida en `onModuleInit` y el
 * proceso no arranca sin ellas) y toda operación que falla lanza. Así, si el
 * bucket no está disponible, la petición falla y no se persiste nada.
 */
const S3_CONNECT_TIMEOUT_MS = 5_000;
const S3_SOCKET_TIMEOUT_MS = 30_000;
const S3_REQUEST_TIMEOUT_MS = 120_000;
const S3_HEALTHCHECK_TIMEOUT_MS = 6_000;
const S3_MAX_ATTEMPTS = 3;
const S3_MAX_SOCKETS = 50;
const S3_KEEPALIVE_MS = 30_000;

/** Límite de concurrencia para operaciones S3 en paralelo (Copy/Head/Put). */
export const S3_MAX_CONCURRENCY = 8;

export type ConcurrencyResult<R> =
  { status: 'fulfilled'; value: R } | { status: 'rejected'; reason: unknown };

/**
 * Ejecuta `worker` sobre `items` con concurrencia acotada (por defecto 8).
 * Si `stopOnError` es true, deja de iniciar nuevos ítems tras el primer fallo
 * pero espera a que terminen todos los ítems ya en vuelo para permitir un
 * rollback completo sin dejar objetos huérfanos.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  opts?: { stopOnError?: boolean },
): Promise<Array<ConcurrencyResult<R>>> {
  if (items.length === 0) return [];
  const maxWorkers = Math.max(1, Math.min(limit, items.length));
  const results = new Array<ConcurrencyResult<R>>(items.length);
  let nextIndex = 0;
  let failed = false;

  const runWorker = async () => {
    while (nextIndex < items.length) {
      if (opts?.stopOnError && failed) return;
      const idx = nextIndex;
      nextIndex += 1;
      try {
        const value = await worker(items[idx], idx);
        results[idx] = { status: 'fulfilled', value };
      } catch (reason: unknown) {
        failed = true;
        results[idx] = { status: 'rejected', reason };
      }
    }
  };

  await Promise.all(Array.from({ length: maxWorkers }, () => runWorker()));
  return results;
}

@Injectable()
export class StorageService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StorageService.name);
  private client: S3Client | null = null;
  private readonly putLocks = new Map<string, Promise<void>>();

  /**
   * Falla el arranque si falta cualquier credencial. Un contenedor que no
   * puede guardar documentos no debe quedarse "healthy" aceptando tráfico.
   */
  onModuleInit(): void {
    const missing = this.missingConfig();
    if (missing.length) {
      throw new Error(
        `Almacenamiento S3 no configurado. Faltan en el entorno: ${missing.join(', ')}. ` +
          'Sin estas variables la aplicación no puede guardar documentos.',
      );
    }
    const c = this.cfg();
    this.assertSecureEndpoint(c.endpoint);
    this.s3();
    this.logger.log(
      `Almacenamiento S3: bucket ${c.bucket}, prefijo ${c.prefix || '(raíz)'}, endpoint ${c.endpoint}`,
    );
  }

  onModuleDestroy(): void {
    if (this.client && typeof this.client.destroy === 'function') {
      this.client.destroy();
    }
    this.client = null;
  }

  /**
   * Exige HTTPS en `S3_ENDPOINT` para garantizar cifrado en tránsito. Solo
   * permite HTTP hacia localhost/127.0.0.1 fuera de producción (p. ej. MinIO local).
   */
  private assertSecureEndpoint(endpoint: string): void {
    let parsed: URL;
    try {
      parsed = new URL(endpoint);
    } catch {
      throw new Error(`S3_ENDPOINT no es una URL válida: "${endpoint}".`);
    }
    if (parsed.protocol === 'https:') return;
    const isLocalDev =
      process.env.NODE_ENV !== 'production' &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    if (!isLocalDev) {
      throw new Error(
        `S3_ENDPOINT debe usar HTTPS (recibido: "${parsed.protocol}//${parsed.host}").`,
      );
    }
  }

  private cfg() {
    return {
      bucket: process.env.S3_BUCKET?.trim() ?? '',
      accessKeyId: process.env.S3_ACCESS_KEY_ID?.trim() ?? '',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY?.trim() ?? '',
      region: process.env.S3_REGION?.trim() || 'LA-SANTIAGO',
      endpoint: process.env.S3_ENDPOINT?.trim() ?? '',
      forcePathStyle: (process.env.S3_FORCE_PATH_STYLE ?? 'false') === 'true',
      prefix: (process.env.S3_PREFIX ?? '').replace(/\/+$/, ''),
    };
  }

  /** Variables obligatorias ausentes o vacías. Vacío = configuración válida. */
  private missingConfig(): string[] {
    const c = this.cfg();
    const required: [string, string][] = [
      ['S3_BUCKET', c.bucket],
      ['S3_ACCESS_KEY_ID', c.accessKeyId],
      ['S3_SECRET_ACCESS_KEY', c.secretAccessKey],
      ['S3_ENDPOINT', c.endpoint],
    ];
    return required.filter(([, v]) => !v).map(([k]) => k);
  }

  /** Devuelve true cuando hay un bucket y credenciales configurados. */
  enabled(): boolean {
    return this.missingConfig().length === 0;
  }

  /** Clave completa en el bucket (con el prefijo S3_PREFIX). */
  keyFor(relPath: string): string {
    if (relPath.includes('\0')) {
      throw new Error('Ruta S3 inválida: contiene caracteres nulos.');
    }
    const segments = relPath.split('/').filter(Boolean);
    if (segments.length === 0) {
      throw new Error('Ruta S3 inválida: la ruta no puede estar vacía.');
    }
    if (segments.some((seg) => seg === '.' || seg === '..')) {
      throw new Error('Ruta S3 inválida: no se permiten segmentos relativos.');
    }
    const c = this.cfg();
    const clean = segments.join('/');
    return c.prefix ? `${c.prefix}/${clean}` : clean;
  }

  private s3(): S3Client {
    if (!this.client) {
      const c = this.cfg();
      this.client = new S3Client({
        region: c.region,
        endpoint: c.endpoint,
        credentials: {
          accessKeyId: c.accessKeyId,
          secretAccessKey: c.secretAccessKey,
        },
        forcePathStyle: c.forcePathStyle,
        maxAttempts: S3_MAX_ATTEMPTS,
        retryMode: 'standard',
        requestHandler: {
          connectionTimeout: S3_CONNECT_TIMEOUT_MS,
          socketTimeout: S3_SOCKET_TIMEOUT_MS,
          requestTimeout: S3_REQUEST_TIMEOUT_MS,
          throwOnRequestTimeout: true,
          httpsAgent: {
            keepAlive: true,
            keepAliveMsecs: S3_KEEPALIVE_MS,
            maxSockets: S3_MAX_SOCKETS,
            maxFreeSockets: 10,
          },
        },
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      });
    }
    return this.client;
  }

  private contentTypeFor(relPath: string): string {
    const ext = extname(relPath).split('.').pop()?.toLowerCase();
    return CONTENT_TYPES[`.${ext}`] ?? 'application/octet-stream';
  }

  /**
   * Sube los bytes a una ruta relativa. Lanza ante cualquier fallo: el
   * llamador no debe persistir una fila si el objeto no llegó al bucket.
   */
  async put(relPath: string, body: Buffer): Promise<void> {
    await this.s3().send(
      new PutObjectCommand({
        Bucket: this.cfg().bucket,
        Key: this.keyFor(relPath),
        Body: body,
        ContentType: this.contentTypeFor(relPath),
      }),
    );
  }

  /**
   * ¿Existe el objeto? Se usa para desambiguar nombres sin sobrescribir.
   *
   * Solo el "no existe" (404/NoSuchKey/NotFound) devuelve false. Cualquier otro
   * fallo (403, 500, timeout…) se propaga: si se tratara como "no existe",
   * `putUnique` creería que el nombre está libre y sobrescribiría un documento
   * ya guardado.
   */
  async exists(relPath: string): Promise<boolean> {
    try {
      await this.s3().send(
        new HeadObjectCommand({
          Bucket: this.cfg().bucket,
          Key: this.keyFor(relPath),
        }),
      );
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }

  /**
   * Serializa operaciones `putUnique` que apuntan al mismo nombre base dentro
   * del mismo directorio para evitar la carrera TOCTOU (`exists()` → `put()`).
   */
  private async withPutLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.putLocks.get(key);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev
      ? prev.then(
          () => gate,
          () => gate,
        )
      : gate;
    this.putLocks.set(key, tail);
    if (prev) {
      await prev.catch(() => undefined);
    }
    try {
      return await fn();
    } finally {
      release();
      if (this.putLocks.get(key) === tail) {
        this.putLocks.delete(key);
      }
    }
  }

  /**
   * Sube el archivo en `dir` desambiguando el nombre con un contador si ya
   * existe (`dictamen.pdf`, `dictamen(1).pdf`, ...) y devuelve la ruta relativa
   * definitiva. Nunca sobrescribe un objeto existente antes del commit en BD.
   */
  async putUnique(
    dir: string,
    filename: string,
    body: Buffer,
    _ignorePaths?: Iterable<string | null | undefined>,
  ): Promise<string> {
    void _ignorePaths;
    const base = dir ? `${dir}/${filename}` : filename;
    return this.withPutLock(base, async () => {
      const dot = filename.lastIndexOf('.');
      const stem = dot > 0 ? filename.slice(0, dot) : filename;
      const ext = dot > 0 ? filename.slice(dot) : '';

      if (!(await this.exists(base))) {
        await this.put(base, body);
        return base;
      }

      for (let counter = 1; counter < 1000; counter += 1) {
        const candidate = dir
          ? `${dir}/${stem}(${counter})${ext}`
          : `${stem}(${counter})${ext}`;
        if (await this.exists(candidate)) continue;
        await this.put(candidate, body);
        return candidate;
      }
      throw new Error(
        `No se pudo asignar un nombre libre para "${filename}" en "${dir}" (1000 colisiones).`,
      );
    });
  }

  /**
   * Copia un objeto dentro del mismo bucket de `sourceRelPath` a `destRelPath`.
   * Codifica cada segmento del CopySource para compatibilidad con OBS/S3 cuando
   * el nombre tiene espacios, tildes o símbolos como `°`/`(1)`.
   */
  async copyRel(sourceRelPath: string, destRelPath: string): Promise<void> {
    const c = this.cfg();
    const srcKey = this.keyFor(sourceRelPath);
    const encodedSrc = srcKey
      .split('/')
      .map((seg) =>
        encodeURIComponent(seg).replace(
          /[!'()*]/g,
          (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
        ),
      )
      .join('/');
    await this.s3().send(
      new CopyObjectCommand({
        Bucket: c.bucket,
        CopySource: `${c.bucket}/${encodedSrc}`,
        Key: this.keyFor(destRelPath),
      }),
    );
  }

  /**
   * Elimina todos los objetos (incluidos marcadores de carpeta si existieran)
   * bajo `relDir` para que el prefijo/carpeta virtual desaparezca por completo
   * del bucket S3/OBS.
   */
  async removePrefix(relDir: string): Promise<void> {
    const c = this.cfg();
    const cleanDir = relDir.split('/').filter(Boolean).join('/');
    if (!cleanDir) {
      throw new Error('removePrefix requiere un subdirectorio no vacío.');
    }
    const fullPrefix = `${this.keyFor(cleanDir)}/`;
    let continuationToken: string | undefined;

    do {
      const resp = await this.s3().send(
        new ListObjectsV2Command({
          Bucket: c.bucket,
          Prefix: fullPrefix,
          ContinuationToken: continuationToken,
        }),
      );
      const keys = (resp.Contents ?? [])
        .map((obj) => obj.Key)
        .filter((k): k is string => Boolean(k));
      for (let i = 0; i < keys.length; i += 1000) {
        const batch = keys.slice(i, i + 1000);
        const delResp = (await this.s3().send(
          new DeleteObjectsCommand({
            Bucket: c.bucket,
            Delete: {
              Objects: batch.map((Key) => ({ Key })),
              Quiet: true,
            },
          }),
        )) as
          { Errors?: Array<{ Key?: string; Message?: string }> } | undefined;
        if (delResp?.Errors?.length) {
          const summary = delResp.Errors.slice(0, 10)
            .map((e) => `${e.Key ?? '?'} (${e.Message ?? 'error'})`)
            .join(', ');
          this.logger.warn(
            `removePrefix("${cleanDir}") tuvo ${delResp.Errors.length} error(es) parciales al eliminar objetos: ${summary}`,
          );
        }
      }
      continuationToken = resp.IsTruncated
        ? resp.NextContinuationToken
        : undefined;
    } while (continuationToken);
  }

  /**
   * Elimina múltiples objetos en lote (`DeleteObjectsCommand`, bloques de 1000).
   * Garantiza que toda clave pase por `keyFor()` (siempre dentro de `S3_PREFIX`
   * y sin segmentos relativos) y reporta errores parciales sin abortar el resto.
   */
  async removeManyRel(relPaths: Iterable<string | null | undefined>): Promise<{
    deleted: string[];
    failed: Array<{ path: string; reason: string }>;
  }> {
    const c = this.cfg();
    const expectedPrefix = c.prefix ? `${c.prefix}/` : '';
    const uniquePaths = new Set<string>();
    for (const p of relPaths) {
      if (typeof p === 'string' && p.trim().length > 0) {
        uniquePaths.add(p);
      }
    }
    if (uniquePaths.size === 0) {
      return { deleted: [], failed: [] };
    }

    const failed: Array<{ path: string; reason: string }> = [];
    const keyToRel = new Map<string, string>();
    const validKeys: string[] = [];

    for (const relPath of uniquePaths) {
      try {
        const fullKey = this.keyFor(relPath);
        if (expectedPrefix && !fullKey.startsWith(expectedPrefix)) {
          failed.push({
            path: relPath,
            reason: 'Clave fuera del prefijo S3 permitido',
          });
          continue;
        }
        keyToRel.set(fullKey, relPath);
        validKeys.push(fullKey);
      } catch (err) {
        failed.push({ path: relPath, reason: erroToString(err) });
      }
    }

    const deleted: string[] = [];
    for (let i = 0; i < validKeys.length; i += 1000) {
      const batchKeys = validKeys.slice(i, i + 1000);
      try {
        const resp = (await this.s3().send(
          new DeleteObjectsCommand({
            Bucket: c.bucket,
            Delete: {
              Objects: batchKeys.map((Key) => ({ Key })),
              Quiet: true,
            },
          }),
        )) as
          | {
              Errors?: Array<{ Key?: string; Code?: string; Message?: string }>;
            }
          | undefined;

        const batchFailedKeys = new Set<string>();
        for (const errItem of resp?.Errors ?? []) {
          if (errItem.Key) {
            batchFailedKeys.add(errItem.Key);
            failed.push({
              path: keyToRel.get(errItem.Key) ?? errItem.Key,
              reason: errItem.Message || errItem.Code || 'DeleteObjects error',
            });
          }
        }
        for (const key of batchKeys) {
          if (!batchFailedKeys.has(key)) {
            deleted.push(keyToRel.get(key) ?? key);
          }
        }
      } catch (err) {
        const reason = erroToString(err);
        for (const key of batchKeys) {
          failed.push({ path: keyToRel.get(key) ?? key, reason });
        }
      }
    }

    if (failed.length > 0) {
      const detail = failed
        .slice(0, 10)
        .map((f) => `${f.path} (${f.reason})`)
        .join(', ');
      this.logger.warn(
        `removeManyRel tuvo ${failed.length} error(es) parciales: ${detail}`,
      );
    }

    return { deleted, failed };
  }

  /**
   * Elimina el objeto. Lanza si el bucket no confirma el borrado, de modo que
   * la fila de `documents` no se elimine dejando un objeto huérfano.
   */
  async removeRel(relPath: string): Promise<void> {
    await this.s3().send(
      new DeleteObjectCommand({
        Bucket: this.cfg().bucket,
        Key: this.keyFor(relPath),
      }),
    );
  }

  /** Lee los bytes del objeto. Lanza si no existe o no se puede leer. */
  async readRel(relPath: string): Promise<Buffer> {
    const result = await this.s3().send(
      new GetObjectCommand({
        Bucket: this.cfg().bucket,
        Key: this.keyFor(relPath),
      }),
    );
    return streamToBuffer(result.Body);
  }

  /**
   * Devuelve un stream legible del objeto en OBS para servirlo a través del
   * backend sin redirigir al bucket. Necesario para la vista previa inline: OBS
   * ignora el override Content-Disposition:inline si el objeto fue subido con
   * metadata de descarga y además evita depender de que el bucket tenga
   * cabeceras CORS para leer los bytes con fetch.
   *
   * Devuelve null solo si el objeto no existe; cualquier otro fallo se propaga
   * para no disfrazar un problema de red como "archivo inexistente".
   */
  async getObjectStream(relPath: string): Promise<{
    stream: NodeJS.ReadableStream;
    contentType: string;
    length?: number;
  } | null> {
    const c = this.cfg();
    const key = this.keyFor(relPath);
    try {
      const obj = await this.s3().send(
        new GetObjectCommand({ Bucket: c.bucket, Key: key }),
      );
      if (!obj.Body) return null;
      return {
        stream: obj.Body as unknown as NodeJS.ReadableStream,
        contentType: this.contentTypeFor(relPath),
        length: obj.ContentLength,
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  /** Verificación de conectividad y configuración para el healthcheck. */
  async healthCheck(): Promise<{
    configured: boolean;
    ok: boolean;
    message: string;
    bucket?: string;
  }> {
    const missing = this.missingConfig();
    if (missing.length) {
      return {
        configured: false,
        ok: false,
        message: `S3 no configurado (faltan ${missing.join(', ')}).`,
      };
    }
    const c = this.cfg();
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      S3_HEALTHCHECK_TIMEOUT_MS,
    );
    try {
      // El HeadBucket cancela realmente el socket vía AbortSignal si excede 6 s,
      // evitando conexiones colgadas y sin bloquear el healthcheck de Docker.
      await this.s3().send(new HeadBucketCommand({ Bucket: c.bucket }), {
        abortSignal: controller.signal,
      });
      return {
        configured: true,
        ok: true,
        bucket: c.bucket,
        message: `S3 conectado (${c.bucket}${c.prefix ? `, prefijo ${c.prefix}` : ''}).`,
      };
    } catch (err) {
      const aborted = controller.signal.aborted;
      const detail = aborted
        ? `timeout (${S3_HEALTHCHECK_TIMEOUT_MS / 1000}s)`
        : sanitizeS3HealthError(err);
      this.logger.warn(
        `Healthcheck S3 falló (${detail}): ${erroToString(err)}`,
      );
      return {
        configured: true,
        ok: false,
        bucket: c.bucket,
        message: `S3 no accesible (${detail}).`,
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

function erroToString(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sanitizeS3HealthError(err: unknown): string {
  const e = err as {
    name?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  if (e?.$metadata?.httpStatusCode) {
    return `HTTP ${e.$metadata.httpStatusCode}`;
  }
  if (e?.code && /^[A-Z0-9_]+$/i.test(e.code)) {
    return e.code;
  }
  if (e?.name && /^[A-Za-z0-9_]+$/.test(e.name)) {
    return e.name;
  }
  return 'error de conexión';
}

/** ¿El error corresponde a "el objeto no existe" (404/NoSuchKey)? */
function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e?.name === 'NoSuchKey' ||
    e?.name === 'NotFound' ||
    e?.$metadata?.httpStatusCode === 404
  );
}

async function streamToBuffer(body: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body);
  if (
    body &&
    typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] ===
      'function'
  ) {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  return Buffer.from([]);
}
