/**
 * Confinamiento de lectura por rol.
 *
 * El sistema no tiene propiedad por usuario (flujo de oficina compartida): los
 * roles de operación (admin/procesador/asistente) ven todos los convenios. El
 * rol `viewer` ("Solo Lectura") sí queda confinado a los convenios ya
 * formalizados: nunca debe ver propuestas en etapa interna (ETAPA_1), el
 * expediente en trámite ni el envío a Rectorado.
 *
 * Cualquier lista o detalle de convenio expuesto al rol restringido debe pasar
 * por estos helpers; de lo contrario se produce una fuga de confidencialidad
 * (Fase 2 · H2.1).
 */
export const VIEWER_VISIBLE_STATUSES = [
  'REGISTRADO',
  'PUBLICADO',
  'EN_SEGUIMIENTO',
  'SEGUIMIENTO_CONCLUIDO',
] as const;

/** ¿El rol debe ver únicamente convenios formalizados? */
export function isRestrictedRole(role?: string | null): boolean {
  return role === 'viewer';
}

/** ¿Un convenio en este estado es visible para el rol restringido? */
export function isVisibleToRestricted(status?: string | null): boolean {
  return (
    !!status && (VIEWER_VISIBLE_STATUSES as readonly string[]).includes(status)
  );
}

/**
 * Intersecta un filtro de estado existente con el conjunto visible para el rol
 * restringido. Devuelve la lista de estados permitidos (posiblemente vacía, lo
 * que en Prisma equivale a "sin resultados").
 *
 * - Sin filtro previo: devuelve todos los visibles.
 * - Con `{ in: [...] }`: devuelve la intersección.
 * - Con un estado suelto: lo conserva solo si es visible.
 */
export function restrictStatusList(
  current?: { in?: readonly string[] } | string | null,
): string[] {
  const visible = VIEWER_VISIBLE_STATUSES as readonly string[];
  if (current == null) return [...visible];
  if (typeof current === 'string') {
    return visible.includes(current) ? [current] : [];
  }
  return (current.in ?? []).filter((s) => visible.includes(s));
}

/** Eventos públicos de hitos formales visibles para el rol `viewer`. */
export const VIEWER_ALLOWED_EVENT_TYPES = [
  'CONVENIO_SUSCRITO',
  'CONVENIO_REGISTRADO',
  'CONVENIO_PUBLICADO',
  'SEGUIMIENTO_INICIADO',
  'SEGUIMIENTO_CONCLUIDO',
  'ADENDA_REGISTRADA',
  'VIGENCIA_VIGENTE',
  'VIGENCIA_SUSPENDIDO',
  'VIGENCIA_RESCINDIDO',
  'VIGENCIA_VENCIDO',
  'ENTREGABLE_REGISTRADO',
] as const;

/** Códigos de documentos formales visibles para el rol `viewer`. */
export const VIEWER_ALLOWED_DOC_CODES = [
  'CONVENIO_FIRMADO',
  'PUBLICACION',
  'ADENDA_FIRMADA',
  'PLAN_DE_TRABAJO',
  'INFORME_SEMESTRAL',
  'INFORME_FINAL',
] as const;

/**
 * Redacta metadatos internos (oficio de Rectorado, observaciones internas,
 * nombres previos de archivo y actor) en eventos expuestos al rol `viewer`.
 */
export function sanitizeEventForViewer<T extends Record<string, unknown>>(
  event: T,
): T {
  const sanitized: Record<string, unknown> = {
    ...event,
    actor_user_id: null,
  };
  if (
    event.metadata &&
    typeof event.metadata === 'object' &&
    !Array.isArray(event.metadata)
  ) {
    const meta = { ...(event.metadata as Record<string, unknown>) };
    delete meta.rectorate_oficio_number;
    delete meta.observations;
    delete meta.previous_name;
    sanitized.metadata = meta;
  }
  return sanitized as T;
}

/**
 * Redacta PII y campos internos de gestión en un convenio expuesto al rol
 * restringido (`viewer`).
 */
export function redactAgreementForViewer<T extends Record<string, unknown>>(
  agreement: T,
): T {
  const redacted: Record<string, unknown> = {
    ...agreement,
    applicant_name: null,
    applicant_email: null,
    applicant_unit: null,
    rectorate_oficio_number: null,
    observations: null,
  };
  if ('responsables' in agreement) {
    redacted.responsables = [];
  }
  return redacted as T;
}
