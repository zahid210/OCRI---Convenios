import type { Request } from 'express';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import type { StorageEngine } from 'multer';
import { randomUUID } from 'crypto';
import { basename, extname } from 'path';
import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';

/**
 * Callback de un StorageEngine de multer. Los tipos publicados declaran el
 * primer parámetro como `any`; aquí se estrecha a `unknown` para no propagar
 * valores sin comprobar.
 */
type MulterCb = (error?: unknown, info?: Partial<Express.Multer.File>) => void;

/** 50 MB por archivo */
export const MAX_FILE_SIZE = 50 * 1024 * 1024;

/** 150 MB por request multipart (suma de archivos + campos). */
export const MAX_TOTAL_UPLOAD_BYTES = 150 * 1024 * 1024;

/** Formato institucional del código de trámite NNN-YYYY (p. ej. 013-2021). */
const TRAMITE_CODE_RE = /^\d+-\d{4}$/;

/** Caracteres permitidos en nombres de dependencia usados como carpeta. */
const DEPENDENCIA_NAME_RE = /^[\w.\-() °º\u00A0-\u017F]{1,100}$/;

/**
 * Extrae el año de un nombre de archivo con el patrón institucional
 * `NNN-YYYY.<ext>` (p. ej. "001-2024.pdf" -> "2024"). Si el nombre no sigue
 * ese patrón devuelve "" (el archivo queda en la raíz del prefijo).
 */
export function yearSubdir(filename: string): string {
  const base = filename.split('/').pop()?.split('\\').pop() || filename;
  const m = base.match(/^(\d+)-(\d{4})[.\s]/);
  return m ? m[2] : '';
}

/**
 * Ruta relativa bajo el prefijo S3 con la que se persiste un archivo en la BD.
 * Los documentos institucionales `NNN-YYYY.ext` se organizan en subcarpetas
 * por año ("2021/001-2021.pdf"); cualquier otro nombre se guarda tal cual en la
 * raíz para no romper archivos generados (oficios, expedientes, etc.).
 *
 * Esta función es pura: solo compone la ruta. El archivo vive en el bucket.
 */
export function storePath(filename: string): string {
  if (filename.includes('/')) return filename;
  const year = yearSubdir(filename);
  return year ? `${year}/${filename}` : filename;
}

/**
 * Subcarpeta temporal de una propuesta en Etapa 1 antes de contar con código
 * oficial de convenio. Formato: `propuestas/{año}/propuesta-{id}`.
 */
export function proposalDir(
  agreementId: number | bigint,
  createdAt: Date | string | null,
): string {
  const year = currentLimaYear(createdAt ? new Date(createdAt) : new Date());
  return `propuestas/${year}/propuesta-${String(agreementId)}`;
}

/**
 * Prefijo temporal relativo para subidas atómicas previas al commit de creación
 * de propuesta: `tmp/{año}/{uuid}` (con `S3_PREFIX=OCRI_convenios` genera
 * `OCRI_convenios/tmp/{año}/{uuid}/`, compatible con una única regla Lifecycle).
 */
export function tempProposalDir(
  createdAt: Date | string | null = new Date(),
  uuid: string = randomUUID(),
): string {
  const year = currentLimaYear(createdAt ? new Date(createdAt) : new Date());
  return `tmp/${year}/${uuid}`;
}

const TEMP_PROPOSAL_PREFIX_RE =
  /^(tmp\/\d{4}\/[a-f0-9-]+|propuestas\/\d{4}\/tmp-[a-f0-9-]+)\//;

/**
 * Extrae el prefijo temporal de una ruta relativa de documento, soportando
 * tanto el formato actual (`tmp/{año}/{uuid}/`) como el anterior
 * (`propuestas/{año}/tmp-{uuid}/`).
 */
export function matchTempProposalPrefix(filePath: string): string | null {
  return filePath.match(TEMP_PROPOSAL_PREFIX_RE)?.[1] ?? null;
}

/** Año calendario actual en hora oficial de Perú (America/Lima, UTC-5). */
export function currentLimaYear(now = new Date()): number {
  return Number(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Lima',
      year: 'numeric',
    }).format(now),
  );
}

/**
 * Normaliza el código oficial del convenio al patrón `código-YYYY`.
 * - Si ya contiene un año de 4 dígitos separado por `-`, `/` o espacio
 *   (p. ej. `001-2026`, `001-2025`, `R.R. N° 0124-2026-UNCP`), lo conserva
 *   en mayúsculas tal cual.
 * - Si no incluye año (p. ej. `001` o `001-`), añade `-{añoActual}` según
 *   la fecha oficial de Perú (`America/Lima`), resultando `001-2026`.
 * - Devuelve `''` si el valor está vacío o compuesto solo por guiones.
 */
export function normalizeAgreementCode(raw: string, year?: number): string {
  const clean = (raw ?? '').trim().toUpperCase().replace(/-+$/, '').trim();
  if (!clean) return '';
  if (/[-/\s](?:19|20)\d{2}(?:$|[-/\s])|^(?:19|20)\d{2}[-/\s]/.test(clean)) {
    return clean;
  }
  return `${clean}-${year ?? currentLimaYear()}`;
}

/**
 * Subcarpeta de un convenio o propuesta dentro del prefijo S3.
 * - Con `tramiteCode` (convenio registrado): `{año}/{código}` (p. ej. `"2025/013-2025"`).
 * - Sin `tramiteCode` (propuesta en Etapa 1): `propuestas/{año}/propuesta-{id}`.
 */
export function agreementDir(
  tramiteCode: string | null | undefined,
  createdAt: Date | string | null,
  agreementId?: number | bigint | null,
): string {
  const clean = (tramiteCode ?? '').trim();
  if (!clean) {
    if (agreementId != null) {
      return proposalDir(agreementId, createdAt);
    }
    throw new BadRequestException(
      'Código de trámite inválido (se requiere código o identificador de propuesta)',
    );
  }

  if (clean.includes('..') || clean.includes('/') || clean.includes('\\')) {
    throw new BadRequestException(
      'Código de convenio inválido para la carpeta S3',
    );
  }

  // Formato clásico NNN-YYYY: el año se extrae directamente del código.
  const m = clean.match(TRAMITE_CODE_RE);
  if (m) {
    const yearMatch = clean.match(/^\d+-(\d{4})$/);
    const year = yearMatch
      ? yearMatch[1]
      : currentLimaYear(createdAt ? new Date(createdAt) : new Date());
    return `${year}/${clean}`;
  }

  // Otros formatos institucionales de resolución/código (p. ej. R.R. N° 0124-2026-UNCP).
  const safeSegment = clean.replace(/[^A-Za-z0-9._\-()°ºÀ-ſ ]/g, '_').trim();
  if (!safeSegment) {
    throw new BadRequestException(
      'Código de convenio inválido para la carpeta S3',
    );
  }
  const anyYear = clean.match(/\b((?:19|20)\d{2})\b/);
  const year = anyYear
    ? anyYear[1]
    : currentLimaYear(createdAt ? new Date(createdAt) : new Date());
  return `${year}/${safeSegment}`;
}

/**
 * Subcarpeta para documentos de opinión de una dependencia dentro del
 * convenio o propuesta, nombrada con el código de la dependencia (p. ej. VRI, VRAC, OAJ).
 * Formato: `{carpeta_convenio_o_propuesta}/opiniones/{código_dependencia}`.
 */
export function opinionDir(
  tramiteCode: string | null | undefined,
  createdAt: Date | string | null,
  dependenciaCode: string,
  agreementId?: number | bigint | null,
): string {
  const cleanCode = (dependenciaCode || '').trim();
  if (
    !DEPENDENCIA_NAME_RE.test(cleanCode) ||
    cleanCode === '.' ||
    cleanCode === '..' ||
    cleanCode.includes('..')
  ) {
    throw new BadRequestException(
      'Código de dependencia inválido para la carpeta',
    );
  }
  return `${agreementDir(tramiteCode, createdAt, agreementId)}/opiniones/${cleanCode}`;
}

/**
 * Subcarpeta de una adenda dentro del convenio en S3.
 * Formato: `{año}/{código}/adendas/adenda-01`.
 */
export function adendaDir(
  tramiteCode: string | null | undefined,
  createdAt: Date | string | null,
  correlative: number,
  agreementId?: number | bigint | null,
): string {
  const num = String(Math.max(1, Math.trunc(correlative))).padStart(2, '0');
  return `${agreementDir(tramiteCode, createdAt, agreementId)}/adendas/adenda-${num}`;
}

/**
 * Subcarpeta para documentos de opinión de una dependencia dentro de una adenda.
 * Formato: `{año}/{código}/adendas/adenda-01/opiniones/{código_dependencia}`.
 */
export function adendaOpinionDir(
  tramiteCode: string | null | undefined,
  createdAt: Date | string | null,
  correlative: number,
  dependenciaCode: string,
  agreementId?: number | bigint | null,
): string {
  const cleanCode = (dependenciaCode || '').trim();
  if (
    !DEPENDENCIA_NAME_RE.test(cleanCode) ||
    cleanCode === '.' ||
    cleanCode === '..' ||
    cleanCode.includes('..')
  ) {
    throw new BadRequestException(
      'Código de dependencia inválido para la carpeta',
    );
  }
  return `${adendaDir(tramiteCode, createdAt, correlative, agreementId)}/opiniones/${cleanCode}`;
}

/**
 * Nombre de archivo canónico del oficio de solicitud de opinión de una
 * dependencia. Es la única fuente de verdad: lo usan tanto el oficio generado
 * por el sistema (`PdfMergerService.generateOficioSolicitud`) como el que se
 * carga manualmente (`ProcessService.uploadOficioOpinion`), de modo que ambos
 * flujos conviven en la misma carpeta con un nombre predecible — requisito para
 * que el reemplazo (`putUnique`) desambigue con `(1)`, `(2)`… en lugar de
 * duplicar variantes. Un nombre fijo evita además que el layout dependa de lo
 * que devuelva el renderer.
 */
export function oficioSolicitudFilename(dependenciaName: string): string {
  const safe = (dependenciaName || 'Dependencia').replace(/[^a-zA-Z0-9]/g, '_');
  return `oficio-solicitud-${safe}.pdf`;
}

/**
 * Ruta relativa definitiva del oficio de solicitud de opinión (carpeta +
 * nombre), independiente de si el archivo se generó o se subió a mano.
 */
export function oficioSolicitudPath(
  tramiteCode: string | null | undefined,
  createdAt: Date | string | null,
  dependenciaName: string,
  agreementId?: number | bigint | null,
): string {
  return `${opinionDir(tramiteCode, createdAt, dependenciaName, agreementId)}/${oficioSolicitudFilename(
    dependenciaName,
  )}`;
}

const ALLOWED_EXTENSIONS = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.png',
  '.jpg',
  '.jpeg',
]);

/**
 * Extensiones permitidas por tipo de documento.
 * Si un tipo no está aquí, se permite cualquier extensión de ALLOWED_EXTENSIONS.
 */
export const DOC_TYPE_EXTENSIONS: Record<string, Set<string>> = {
  DICTAMEN: new Set(['.pdf']),
  OFICIO_RESPUESTA_OPINION: new Set(['.pdf']),
  PROPUESTA_CONVENIO: new Set(['.docx', '.pdf']),
  PROPUESTA_CONVENIO_FIRMA: new Set(['.docx']),
  CONVENIO_FIRMADO: new Set(['.pdf']),
};

/** Número de bytes mínimo a leer del stream para validar el magic byte. */
const SNIFF_BYTES = 4096;

/** Bytes suficientes para rechazar en el primer chunk archivos no OOXML inválidos. */
const EARLY_SNIFF_BYTES = 8;

const OLE2_HEADER = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function hasPrefix(buf: Buffer, offset: number, bytes: number[]): boolean {
  if (buf.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buf[offset + i] !== bytes[i]) return false;
  }
  return true;
}

function isZip(buf: Buffer): boolean {
  // PK\x03\x04 (zip regular), PK\x05\x06 (empty) o PK\x07\x08 (spanned).
  return (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)
  );
}

/** Firma de la primera parte obligatoria de un contenedor OOXML (docx/xlsx). */
const OOXML_CONTENT_TYPES = Buffer.from('[Content_Types].xml', 'ascii');

/**
 * Un .docx/.xlsx válido es un ZIP cuya primera entrada es `[Content_Types].xml`
 * (lo exige OOXML). Comprobar solo `PK\x03\x04` aceptaba cualquier ZIP
 * renombrado; esto lo descarta sin necesitar una librería de descompresión.
 */
function isOoxml(buf: Buffer): boolean {
  return isZip(buf) && buf.includes(OOXML_CONTENT_TYPES);
}

function isRtf(buf: Buffer): boolean {
  return buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '{\\rtf';
}

/**
 * Verifica que el contenido (primeros bytes) coincida con la extensión
 * declarada. Impide subir HTML/JS/SVG renombrados a .pdf, .png, .jpg, .docx,
 * etc. Para .doc/.xls (formatos legacy variables) se acepta OLE2 o RTF.
 */
const MAGIC_BY_EXT: Record<string, (buf: Buffer) => boolean> = {
  '.pdf': (b) => hasPrefix(b, 0, [0x25, 0x50, 0x44, 0x46]), // %PDF
  '.png': (b) => hasPrefix(b, 0, PNG_HEADER),
  '.jpg': (b) => hasPrefix(b, 0, [0xff, 0xd8, 0xff]),
  '.jpeg': (b) => hasPrefix(b, 0, [0xff, 0xd8, 0xff]),
  '.docx': isOoxml,
  '.xlsx': isOoxml,
  '.doc': (b) => hasPrefix(b, 0, OLE2_HEADER) || isRtf(b),
  '.xls': (b) => hasPrefix(b, 0, OLE2_HEADER) || isRtf(b),
};

/**
 * Corrige el mojibake del `originalname` de archivos subidos.
 * Multer/busboy decodifica el nombre del header Content-Disposition como
 * latin1 (ISO-8859-1). Si el cliente lo envió en UTF-8 (p. ej. "Nº"), el
 * resultado llega doble-codificado ("NÂº"). Esta función lo revierte
 * (latin1 -> utf8) solo cuando la conversión es válida; si el nombre ya era
 * UTF-8 correcto, la conversión seria inválida y se devuelve el original.
 */
export function normalizeUploadName(name: string): string {
  try {
    const fixed = Buffer.from(name, 'latin1').toString('utf8');
    return fixed.includes('\uFFFD') ? name : fixed;
  } catch {
    return name;
  }
}

/**
 * Un archivo tal como lo entrega multer con `memoryStorage`: los bytes viven en
 * el buffer y no existe `path` ni `filename` en disco. Es lo que espera
 * `storeUploadedDocument` para subirlo a S3.
 */
export type UploadFile = { originalname: string; buffer: Buffer };

/**
 * Normaliza el nombre de un archivo subido para usarlo como clave en el
 * bucket:
 * - Se queda solo con el nombre de archivo (descarta cualquier ruta).
 * - Sustituye por `_` los caracteres fuera del conjunto permitido, lo que
 *   neutraliza path traversal y caracteres de control.
 * - Garantiza que termine en una extensión válida.
 *
 * El desambiguado por contador (`dictamen.pdf`, `dictamen(1).pdf`) ya no se
 * resuelve aquí porque antes consultaba `existsSync` en el disco. Ahora lo
 * resuelve `StorageService.putUnique` con un HeadObject contra el bucket.
 */
export function sanitizeUploadName(name: string): string {
  const original = normalizeUploadName(name);
  const leaf = basename(original.split(/[\\/]/).pop() ?? '');
  const ext = extname(leaf).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new BadRequestException(
      `Tipo de archivo no permitido (${ext || 'sin extensión'}). Permitidos: ${[...ALLOWED_EXTENSIONS].join(', ')}`,
    );
  }
  const rawStem = leaf.slice(0, leaf.length - ext.length);
  const MAX_UPLOAD_STEM_LEN = 120;
  const stem = rawStem
    .replace(/[^A-Za-z0-9._\-()°ºÀ-ſ ]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[.\s_]+/, '')
    .trim()
    .slice(0, MAX_UPLOAD_STEM_LEN)
    .trimEnd();
  if (!stem) {
    throw new BadRequestException('Nombre de archivo inválido');
  }
  return `${stem}${ext}`;
}

/** Subconjunto de StorageService que necesita `storeUploadedDocument`. */
export interface DocumentStorer {
  putUnique(
    dir: string,
    filename: string,
    body: Buffer,
    ignorePaths?: Iterable<string | null | undefined>,
  ): Promise<string>;
}

/**
 * Sube un archivo recién subido por multer a la carpeta de su convenio (o a
 * `opts.customDir` si se especifica, como la carpeta de opiniones por código
 * de dependencia) conservando siempre el nombre original del archivo subido.
 */
export async function storeUploadedDocument(
  storer: DocumentStorer,
  file: { originalname: string; buffer: Buffer },
  tramiteCode: string | null | undefined,
  createdAt: Date | string | null,
  opts?: {
    customDir?: string;
    ignorePaths?: Iterable<string | null | undefined>;
    agreementId?: number | bigint | null;
  },
): Promise<string> {
  const name = sanitizeUploadName(file.originalname);
  const dir =
    opts?.customDir ?? agreementDir(tramiteCode, createdAt, opts?.agreementId);
  return opts?.ignorePaths
    ? storer.putUnique(dir, name, file.buffer, opts.ignorePaths)
    : storer.putUnique(dir, name, file.buffer);
}

/**
 * Storage de multer que valida la extensión contra la lista blanca y los magic
 * bytes del stream ANTES de aceptarlo. Acumula directamente los chunks en
 * memoria sin duplicar el buffer en un `PassThrough` intermedio.
 *
 * Los archivos se guardan en memoria y los sube el servicio a S3: no queda
 * nada en el disco del contenedor.
 */
type MulterStorageEngine = StorageEngine;

/**
 * Bytes acumulados en TODO el request (suma de archivos). Se guarda por
 * petición en un WeakMap para no retener referencias ya terminadas. Es el tope
 * real: el guard de `Content-Length` (main.ts) es solo un atajo que un cliente
 * con `Transfer-Encoding: chunked` puede esquivar.
 */
const uploadTotalByReq = new WeakMap<Request, number>();

function safeStorageEngine(): MulterStorageEngine {
  return {
    _handleFile(req: Request, file: Express.Multer.File, cb: MulterCb) {
      const ext = extname(normalizeUploadName(file.originalname)).toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        file.stream.resume();
        return cb(
          new BadRequestException(
            `Tipo de archivo no permitido (${ext || 'sin extensión'}). Permitidos: ${[...ALLOWED_EXTENSIONS].join(', ')}`,
          ),
        );
      }

      const check = MAGIC_BY_EXT[ext];
      const isOoxmlExt = ext === '.docx' || ext === '.xlsx';
      const original = file.stream;

      let headLen = 0;
      let earlyChecked = false;
      const head: Buffer[] = [];
      const chunks: Buffer[] = [];
      let fileSize = 0;
      let rejected = false;
      const reject = (err: Error) => {
        if (rejected) return;
        rejected = true;
        chunks.length = 0;
        original.resume();
        cb(err);
      };

      original.on('data', (chunk: Buffer) => {
        if (rejected) return;

        fileSize += chunk.length;
        const totalBytes = (uploadTotalByReq.get(req) ?? 0) + chunk.length;
        uploadTotalByReq.set(req, totalBytes);
        if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
          return reject(
            new PayloadTooLargeException(
              'El conjunto de archivos supera el límite permitido por petición.',
            ),
          );
        }

        if (headLen < SNIFF_BYTES) {
          const need = Math.min(SNIFF_BYTES - headLen, chunk.length);
          head.push(chunk.subarray(0, need));
          headLen += need;
        }

        // Fail-fast: rechaza en el primer chunk archivos con cabecera inválida
        // (incluido ZIP ausente en .docx/.xlsx), sin acumular hasta 50 MB en RAM.
        if (!earlyChecked && check && headLen >= EARLY_SNIFF_BYTES) {
          earlyChecked = true;
          const headBuf = Buffer.concat(head, headLen);
          const earlyOk = isOoxmlExt ? isZip(headBuf) : check(headBuf);
          if (!earlyOk) {
            return reject(
              new BadRequestException(
                `El contenido del archivo no coincide con su extensión (${ext}).`,
              ),
            );
          }
        }
        chunks.push(chunk);
      });

      original.on('end', () => {
        if (rejected) return;
        if (fileSize === 0) {
          return reject(new BadRequestException('El archivo está vacío.'));
        }
        const fullBuffer = Buffer.concat(chunks, fileSize);
        const target = isOoxmlExt ? fullBuffer : Buffer.concat(head, headLen);
        const ok = check ? check(target) : true;
        if (!ok) {
          return reject(
            new BadRequestException(
              `El contenido del archivo no coincide con su extensión (${ext}).`,
            ),
          );
        }
        cb(null, {
          buffer: fullBuffer,
          size: fileSize,
        });
      });

      original.on('error', (err: Error) => reject(err));
    },

    _removeFile(
      req: Request,
      file: Express.Multer.File,
      cb: (error: Error | null) => void,
    ) {
      delete (file as Partial<Express.Multer.File>).buffer;
      cb(null);
    },
  };
}

export const safeMulterOptions = (): MulterOptions => ({
  storage: safeStorageEngine(),
  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 30,
    fields: 30,
    fieldSize: 2 * 1024 * 1024,
  },
});
