import { BadRequestException } from '@nestjs/common';

// ═══════════════════════════════════════════════════════════════════════════
// Máquina de estados del flujo OCRI (E1 Propuesta → E2 Registro → E3 Seguimiento)
// ═══════════════════════════════════════════════════════════════════════════

export const VALID_TRANSITIONS = {
  RECEPCIONADA: ['OPINIONES_EN_CURSO'],
  OPINIONES_EN_CURSO: ['OPINIONES_COMPLETAS'],
  OPINIONES_COMPLETAS: ['EXPEDIENTE_TECNICO_LISTO'],
  EXPEDIENTE_TECNICO_LISTO: ['ENVIADO_A_RECTORADO'],
  ENVIADO_A_RECTORADO: ['NO_SUSCRITO', 'SUSCRITO'],
  NO_SUSCRITO: [],
  SUSCRITO: ['REGISTRADO'],
  REGISTRADO: ['PUBLICADO'],
  PUBLICADO: ['EN_SEGUIMIENTO'],
  EN_SEGUIMIENTO: ['SEGUIMIENTO_CONCLUIDO'],
  SEGUIMIENTO_CONCLUIDO: [],
} as const satisfies Record<string, readonly string[]>;

export type ProcessStatus = keyof typeof VALID_TRANSITIONS;

/** Etapa asociada a cada estado del proceso. */
export const STATUS_STAGE: Record<string, string> = {
  RECEPCIONADA: 'ETAPA_1_PROPUESTA',
  OPINIONES_EN_CURSO: 'ETAPA_1_PROPUESTA',
  OPINIONES_COMPLETAS: 'ETAPA_1_PROPUESTA',
  EXPEDIENTE_TECNICO_LISTO: 'ETAPA_1_PROPUESTA',
  ENVIADO_A_RECTORADO: 'ETAPA_2_REGISTRO',
  NO_SUSCRITO: 'ETAPA_2_REGISTRO',
  SUSCRITO: 'ETAPA_2_REGISTRO',
  PUBLICADO: 'ETAPA_2_REGISTRO',
  REGISTRADO: 'ETAPA_2_REGISTRO',
  EN_SEGUIMIENTO: 'ETAPA_3_SEGUIMIENTO',
  SEGUIMIENTO_CONCLUIDO: 'ETAPA_3_SEGUIMIENTO',
};

export function validateTransition(current: string, next: string): void {
  const allowed = (VALID_TRANSITIONS as Record<string, readonly string[]>)[
    current
  ];
  if (!allowed || !allowed.includes(next)) {
    throw new BadRequestException(
      `Transición inválida: ${current} → ${next}. Estados permitidos: ${(allowed ?? []).join(', ') || 'ninguno (estado final)'}`,
    );
  }
}

/**
 * Estados en los que el trámite aún está "En Trámite" (propuesta en evaluación,
 * Etapa 1). A partir de SUSCRITO el convenio pasa al ámbito de registro/vigencia.
 * Se incluye ENVIADO_A_RECTORADO para la semántica de reportes ("no suscrito").
 */
export const IN_FLIGHT_STATUSES: ProcessStatus[] = [
  'RECEPCIONADA',
  'OPINIONES_EN_CURSO',
  'OPINIONES_COMPLETAS',
  'EXPEDIENTE_TECNICO_LISTO',
  'ENVIADO_A_RECTORADO',
];

/**
 * Propuestas: estados en los que el trámite todavía es una propuesta (no suscrita).
 * Incluye desde la recepción y evaluación técnica hasta el envío a Rectorado y
 * la conclusión por no suscripción.
 * A partir de SUSCRITO, la iniciativa se convierte en Convenio y pasa a Registro.
 */
export const PROPOSAL_STATUSES: ProcessStatus[] = [
  'RECEPCIONADA',
  'OPINIONES_EN_CURSO',
  'OPINIONES_COMPLETAS',
  'EXPEDIENTE_TECNICO_LISTO',
  'ENVIADO_A_RECTORADO',
  'NO_SUSCRITO',
];

/**
 * Convenios formalizados (post-suscripción de Rectorado): población canónica
 * del directorio `/convenios`, del resumen "Convenios Recientes" del Dashboard,
 * de notificaciones de vigencia y de reportes de convenios.
 */
export const CONVENTION_STATUSES: ProcessStatus[] = [
  'SUSCRITO',
  'REGISTRADO',
  'PUBLICADO',
  'EN_SEGUIMIENTO',
  'SEGUIMIENTO_CONCLUIDO',
];

/** Documentos exigidos para remitir el expediente a Rectorado (fin de E1). */
export const REQUIRED_DOCS_TO_SEND_TO_RECTORADO = [
  'EXPEDIENTE_TECNICO',
  'PROPUESTA_CONVENIO_FIRMA',
  'OFICIO_RESPUESTA_RECTORADO',
] as const;

/** Días por defecto para vencimiento de vigencia tras registro (semáforo). */
export const EXPIRATION_WARNING_DAYS = 90;

/**
 * Máximo de iteraciones de corrección de un entregable observado (Plan de
 * Trabajo / Informe) antes de forzar el cierre del ciclo. Evita el bucle
 * "observado → re-remitir → observado" sin avance; tras el tope, OCRI solo
 * puede registrar el entregable o concluir el seguimiento con trazabilidad.
 */
export const MAX_DELIVERABLE_OBSERVATIONS = 3;

// ═══════════════════════════════════════════════════════════════════════════
// Serialización BigInt → JSON segura
//
// Hay dos capas, deliberadamente complementarias:
//   1. `BigInt.prototype.toJSON` (main.ts) es la red de seguridad global: evita
//      que CUALQUIER BigInt que escape a un `res.json()` rompa la serialización.
//   2. `serializeBigInt` convierte explícitamente payloads de Prisma antes de
//      devolverlos. Con la capa 1 presente su replacer rara vez se ejecuta, pero
//      se mantiene por claridad en los servicios y como defensa si la capa 1 se
//      retira.
// Ambas preservan la precisión: los enteros fuera del rango seguro de JS se
// emiten como string en lugar de truncarse con `Number`.
// ═══════════════════════════════════════════════════════════════════════════

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/** Convierte un BigInt a number, o a string si excede el rango seguro de JS. */
export function bigintToJson(value: bigint): number | string {
  return value >= -MAX_SAFE_BIGINT && value <= MAX_SAFE_BIGINT
    ? Number(value)
    : value.toString();
}

export function serializeBigInt<T>(obj: T): T {
  const parsed: unknown = JSON.parse(
    JSON.stringify(obj, (_key: string, value: unknown) =>
      typeof value === 'bigint' ? bigintToJson(value) : value,
    ),
  );
  return parsed as T;
}

// ═══════════════════════════════════════════════════════════════════════════
// Semáforo de convenios: estado temporal derivado de fechas de vigencia
// ═══════════════════════════════════════════════════════════════════════════

const LIMA_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Lima',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Medianoche UTC correspondiente al día calendario actual en Perú
 * (`America/Lima`, UTC-5). Evita vencer convenios 5 horas antes y compara 1:1
 * contra columnas `@db.Date`.
 */
export function utcToday(now: Date = new Date()): Date {
  const limaDate = LIMA_DATE_FORMATTER.format(now);
  const [y, m, d] = limaDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/** Normaliza una fecha (@db.Date, cadena YYYY-MM-DD o ISO) a medianoche UTC. */
export function toUtcDateOnly(date: Date | string): Date {
  if (typeof date === 'string') {
    const m = date.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) {
      return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    }
  }
  const d = new Date(date);
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  );
}

/**
 * Ancla una fecha de calendario `YYYY-MM-DD` al mediodía UTC (12:00:00Z) para
 * columnas `@db.Timestamp(0)` (`sent_at`, `submitted_at`), evitando que cambie
 * de día calendario en `America/Lima` (UTC-5) o en UTC.
 */
export function toUtcCalendarNoon(value: string): Date {
  const trimmed = value.trim();
  const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    return new Date(
      Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0),
    );
  }
  return new Date(trimmed);
}

export function deriveTemporalStatus(
  endDate?: Date | null,
  now: Date = new Date(),
): {
  temporal_status: 'VIGENTE' | 'POR_VENCER' | 'VENCIDO' | 'SIN_FECHA';
  days_remaining: number | null;
} {
  if (!endDate) return { temporal_status: 'SIN_FECHA', days_remaining: null };

  const todayUtc = utcToday(now);
  const endUtc = toUtcDateOnly(endDate);

  const daysRemaining = Math.round(
    (endUtc.getTime() - todayUtc.getTime()) / (1000 * 60 * 60 * 24),
  );

  if (daysRemaining < 0) {
    return { temporal_status: 'VENCIDO', days_remaining: daysRemaining };
  }
  if (daysRemaining <= EXPIRATION_WARNING_DAYS) {
    return { temporal_status: 'POR_VENCER', days_remaining: daysRemaining };
  }
  return { temporal_status: 'VIGENTE', days_remaining: daysRemaining };
}
