import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';

export const DB_POOL_MIN = 5;
export const DB_POOL_MAX_LIMIT = 50;
export const DB_POOL_DEFAULT = 20;
export const SLOW_QUERY_THRESHOLD_MS = 300;
const SLOW_QUERY_MAX_LENGTH = 500;

export function resolvePoolLimit(
  raw: string | undefined,
  onWarning?: (message: string) => void,
): number {
  if (raw === undefined || raw.trim() === '') {
    return DB_POOL_DEFAULT;
  }

  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed)) {
    onWarning?.(
      `DB_POOL_MAX="${raw}" no es un entero válido; se usa el valor por defecto (${DB_POOL_DEFAULT}).`,
    );
    return DB_POOL_DEFAULT;
  }

  if (parsed < DB_POOL_MIN || parsed > DB_POOL_MAX_LIMIT) {
    const clamped = Math.min(DB_POOL_MAX_LIMIT, Math.max(DB_POOL_MIN, parsed));
    onWarning?.(
      `DB_POOL_MAX=${parsed} está fuera del rango [${DB_POOL_MIN}, ${DB_POOL_MAX_LIMIT}]; se ajusta a ${clamped}.`,
    );
    return clamped;
  }

  return parsed;
}

/**
 * Normaliza la sentencia SQL para logging sin exponer literales ni parámetros.
 * Prisma separa los valores en `event.params` (que nunca se registra); este
 * helper además redacta cualquier literal entre comillas simples en SQL crudo.
 */
export function sanitizeSlowQuery(sql: string): string {
  const compact = sql
    .replace(/'(?:''|[^'])*'/g, "'?'")
    .replace(/\s+/g, ' ')
    .trim();
  if (compact.length <= SLOW_QUERY_MAX_LENGTH) {
    return compact;
  }
  return `${compact.slice(0, SLOW_QUERY_MAX_LENGTH)}...`;
}

/**
 * El entorno (.env) se carga en src/config/env.ts, importado primero por
 * app.module.ts; aquí no se importa dotenv para no dispersar el efecto.
 */
@Injectable()
export class PrismaService
  extends PrismaClient<Prisma.PrismaClientOptions, 'query'>
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error('DATABASE_URL no está definida en el archivo .env');
    }

    const warnings: string[] = [];
    const connectionLimit = resolvePoolLimit(process.env.DB_POOL_MAX, (msg) =>
      warnings.push(msg),
    );

    // Pool explícito: bajo carga (frontend con polling + varios usuarios) el
    // default del driver (10) puede agotarse y bloquear las transacciones
    // interactivas hasta reventar su timeout (P2028).
    // `idleTimeout` (300 s) debe mantenerse por debajo de `@@wait_timeout` (600 s).
    const url = new URL(connectionString);
    const adapter = new PrismaMariaDb({
      host: url.hostname,
      port: url.port ? Number(url.port) : 3306,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password ?? ''),
      database: url.pathname.replace(/^\//, ''),
      connectionLimit,
      acquireTimeout: 10_000,
      connectTimeout: 5_000,
      queryTimeout: 15_000,
      idleTimeout: 300,
      timezone: 'Z',
    });

    super({
      adapter,
      log: [{ emit: 'event', level: 'query' }],
    });

    for (const warning of warnings) {
      this.logger.warn(warning);
    }

    this.$on('query', (event) => {
      if (event.duration > SLOW_QUERY_THRESHOLD_MS) {
        this.logger.warn(
          `Consulta lenta (${event.duration} ms): ${sanitizeSlowQuery(event.query)}`,
        );
      }
    });
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
