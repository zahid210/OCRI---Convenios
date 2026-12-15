/**
 * Configuración del inicio de sesión.
 *
 * AUTH_MODE:
 *   - `microsoft`: solo Microsoft (correo institucional). Recomendado en
 *     producción: el formulario de correo y contraseña queda deshabilitado.
 *   - `hybrid`   : Microsoft + correo y contraseña (transición / pruebas).
 *   - `local`    : solo correo y contraseña (por defecto, desarrollo local).
 *
 * Las variables se leen en cada llamada (no al importar) para que los tests y
 * el arranque las puedan definir sin recargar módulos.
 */

export type AuthMode = 'local' | 'hybrid' | 'microsoft';

/** Cuenta institucional oficial de la oficina OCRI - UNCP. */
export const DEFAULT_OCRI_EMAIL =
  'cooperacionyrelacionesinternacionales@uncp.edu.pe';

const AUTH_MODES: readonly AuthMode[] = ['local', 'hybrid', 'microsoft'];

export interface MicrosoftConfig {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  allowedDomains: string[];
  allowedGroupId: string | null;
}

export function getAuthMode(): AuthMode {
  const raw = (process.env.AUTH_MODE ?? 'local').trim().toLowerCase();
  return (AUTH_MODES as readonly string[]).includes(raw)
    ? (raw as AuthMode)
    : 'local';
}

/** Dominios de correo aceptados (por defecto solo `uncp.edu.pe`). */
export function getAllowedEmailDomains(): string[] {
  const raw = process.env.ALLOWED_EMAIL_DOMAINS ?? 'uncp.edu.pe';
  const domains = raw
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
  return domains.length > 0 ? domains : ['uncp.edu.pe'];
}

/**
 * Correos exactos autorizados para ingresar al sistema OCRI.
 * Por defecto únicamente el correo institucional de la oficina
 * (`SEED_ADMIN_EMAIL` o `cooperacionyrelacionesinternacionales@uncp.edu.pe`).
 */
export function getAllowedMicrosoftEmails(): string[] {
  const raw = process.env.ALLOWED_MICROSOFT_EMAILS?.trim();
  if (raw) {
    const list = raw
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    if (list.length > 0) return list;
  }
  const officeEmail = (process.env.SEED_ADMIN_EMAIL || DEFAULT_OCRI_EMAIL)
    .trim()
    .toLowerCase();
  return [officeEmail];
}

export function isAllowedMicrosoftEmail(email: string): boolean {
  return getAllowedMicrosoftEmails().includes(email.trim().toLowerCase());
}

export function isAllowedEmailDomain(email: string): boolean {
  const at = email.lastIndexOf('@');
  if (at < 0) return false;
  const domain = email.slice(at + 1).toLowerCase();
  return getAllowedEmailDomains().includes(domain);
}

/** URL pública del sistema (sin barra final), p. ej. https://ocri.uncp.edu.pe */
export function getAppPublicUrl(): string {
  return (process.env.APP_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
}

/** Ruta del callback OAuth que se registra en Microsoft Entra ID. */
export const MICROSOFT_CALLBACK_PATH = '/api/auth/microsoft/callback';

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Configuración de Microsoft Entra ID, o `null` si falta algún dato. Solo se
 * acepta un Tenant ID en formato GUID (single-tenant): `common` u
 * `organizations` permitirían cuentas de cualquier organización.
 */
export function getMicrosoftConfig(): MicrosoftConfig | null {
  const tenantId = (process.env.MICROSOFT_TENANT_ID ?? '').trim();
  const clientId = (process.env.MICROSOFT_CLIENT_ID ?? '').trim();
  const clientSecret = (process.env.MICROSOFT_CLIENT_SECRET ?? '').trim();
  const appUrl = getAppPublicUrl();
  if (!tenantId || !clientId || !clientSecret || !appUrl) return null;
  if (!GUID_RE.test(tenantId) || !GUID_RE.test(clientId)) return null;
  const group = (process.env.MICROSOFT_ALLOWED_GROUP_ID ?? '').trim();
  return {
    tenantId,
    clientId,
    clientSecret,
    redirectUri: `${appUrl}${MICROSOFT_CALLBACK_PATH}`,
    allowedDomains: getAllowedEmailDomains(),
    allowedGroupId: group || null,
  };
}

export function isLocalLoginEnabled(): boolean {
  return getAuthMode() !== 'microsoft';
}

export function isMicrosoftLoginEnabled(): boolean {
  return getAuthMode() !== 'local' && getMicrosoftConfig() !== null;
}

/**
 * Valida la configuración al arrancar. En modo `microsoft` sin datos completos
 * nadie podría ingresar: se aborta con un mensaje claro en lugar de levantar
 * un sistema inaccesible.
 */
export function assertAuthConfig(): void {
  const mode = getAuthMode();
  if (mode !== 'microsoft') return;
  const missing: string[] = [];
  for (const name of [
    'MICROSOFT_TENANT_ID',
    'MICROSOFT_CLIENT_ID',
    'MICROSOFT_CLIENT_SECRET',
    'APP_PUBLIC_URL',
  ]) {
    if (!process.env[name]?.trim()) missing.push(name);
  }
  if (missing.length > 0) {
    throw new Error(
      `AUTH_MODE=microsoft requiere: ${missing.join(', ')}. ` +
        'Complete los datos entregados por OTI en .env o use AUTH_MODE=local.',
    );
  }
  if (!getMicrosoftConfig()) {
    throw new Error(
      'MICROSOFT_TENANT_ID y MICROSOFT_CLIENT_ID deben ser GUID válidos ' +
        '(formato xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).',
    );
  }
}
