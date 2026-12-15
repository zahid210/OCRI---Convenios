import { createHmac, timingSafeEqual } from 'node:crypto';
import { getJwtSecret } from '../config/env';

/**
 * Configuración del inicio de sesión (100% dirigida por variables de entorno,
 * sin correos, dominios ni URLs hardcodeadas).
 *
 * AUTH_MODE:
 *   - `microsoft`: solo Microsoft Entra ID (producción; bloquea contraseñas).
 *   - `hybrid`   : Microsoft + credenciales locales (transición / pruebas).
 *   - `local`    : solo credenciales locales (por defecto).
 */

export type AuthMode = 'local' | 'hybrid' | 'microsoft';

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

/** Dominios de correo permitidos desde `ALLOWED_EMAIL_DOMAINS` (separados por coma). */
export function getAllowedEmailDomains(): string[] {
  const raw = process.env.ALLOWED_EMAIL_DOMAINS ?? '';
  return raw
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
}

/**
 * Correos exactos autorizados para ingresar con Microsoft.
 * Se lee de `ALLOWED_MICROSOFT_EMAILS` y, si está vacío, de `SEED_ADMIN_EMAIL`.
 * Si ambos están vacíos devuelve `[]` (fail-closed: nadie ingresa).
 */
export function getAllowedMicrosoftEmails(): string[] {
  const raw = process.env.ALLOWED_MICROSOFT_EMAILS?.trim();
  if (raw) {
    return raw
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
  }
  const officeEmail = (process.env.SEED_ADMIN_EMAIL ?? '').trim().toLowerCase();
  return officeEmail ? [officeEmail] : [];
}

export function isAllowedMicrosoftEmail(email: string): boolean {
  const allowed = getAllowedMicrosoftEmails();
  if (allowed.length === 0) return false;
  return allowed.includes(email.trim().toLowerCase());
}

export function isAllowedEmailDomain(email: string): boolean {
  const domains = getAllowedEmailDomains();
  if (domains.length === 0) return false;
  const at = email.lastIndexOf('@');
  if (at < 0) return false;
  const domain = email.slice(at + 1).toLowerCase();
  return domains.includes(domain);
}

/** URL pública del sistema (sin barra final), validada como http/https. */
export function getAppPublicUrl(): string {
  const raw = (process.env.APP_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return raw;
  } catch {
    return '';
  }
}

/** Ruta del callback OAuth que se registra en Microsoft Entra ID. */
export const MICROSOFT_CALLBACK_PATH = '/api/auth/microsoft/callback';

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Configuración de Microsoft Entra ID, o `null` si falta algún dato.
 * Solo acepta Tenant ID y Client ID en formato GUID (single-tenant estricto).
 */
export function getMicrosoftConfig(): MicrosoftConfig | null {
  const tenantId = (process.env.MICROSOFT_TENANT_ID ?? '').trim();
  const clientId = (process.env.MICROSOFT_CLIENT_ID ?? '').trim();
  const clientSecret = (process.env.MICROSOFT_CLIENT_SECRET ?? '').trim();
  const appUrl = getAppPublicUrl();
  const allowedDomains = getAllowedEmailDomains();
  if (
    !tenantId ||
    !clientId ||
    !clientSecret ||
    !appUrl ||
    allowedDomains.length === 0
  ) {
    return null;
  }
  if (!GUID_RE.test(tenantId) || !GUID_RE.test(clientId)) return null;
  const group = (process.env.MICROSOFT_ALLOWED_GROUP_ID ?? '').trim();
  return {
    tenantId,
    clientId,
    clientSecret,
    redirectUri: `${appUrl}${MICROSOFT_CALLBACK_PATH}`,
    allowedDomains,
    allowedGroupId: group || null,
  };
}

export function isLocalLoginEnabled(): boolean {
  return getAuthMode() !== 'microsoft';
}

export function isMicrosoftLoginEnabled(): boolean {
  return (
    getAuthMode() !== 'local' &&
    getMicrosoftConfig() !== null &&
    getAllowedMicrosoftEmails().length > 0
  );
}

/** Ventana máxima de frescura para llamadas internas firmadas BFF -> Backend. */
const INTERNAL_AUTH_MAX_SKEW_MS = 60_000;

/**
 * Verifica el header `x-internal-auth` (`<timestampMs>.<hmacBase64Url>`) que
 * firma el proxy BFF de Next.js con `JWT_SECRET` para endpoints internos
 * (`microsoft/authorize` y `microsoft/exchange`). Impide invocar estos
 * endpoints directamente en la red interna sin pasar por el proxy BFF.
 */
export function verifyBffInternalHeader(
  headerValue: string | string[] | undefined,
  action: string,
): boolean {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw) return false;
  const dot = raw.indexOf('.');
  if (dot <= 0) return false;

  const tsStr = raw.slice(0, dot);
  const providedSigStr = raw.slice(dot + 1);
  const ts = Number(tsStr);
  if (
    !Number.isFinite(ts) ||
    Math.abs(Date.now() - ts) > INTERNAL_AUTH_MAX_SKEW_MS
  ) {
    return false;
  }

  let secret: string;
  try {
    secret = getJwtSecret();
  } catch {
    return false;
  }

  const expected = createHmac('sha256', secret)
    .update(`bff:${action}:${tsStr}`)
    .digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(
      providedSigStr.replace(/-/g, '+').replace(/_/g, '/'),
      'base64',
    );
  } catch {
    return false;
  }
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

/**
 * Valida la configuración al arrancar. En `AUTH_MODE=microsoft` aborta si falta
 * cualquier parámetro obligatorio (fail-closed, sin defaults hardcodeados).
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
    'ALLOWED_EMAIL_DOMAINS',
  ]) {
    if (!process.env[name]?.trim()) missing.push(name);
  }
  if (getAllowedMicrosoftEmails().length === 0) {
    missing.push('ALLOWED_MICROSOFT_EMAILS (o SEED_ADMIN_EMAIL)');
  }
  if (missing.length > 0) {
    throw new Error(
      `AUTH_MODE=microsoft requiere: ${missing.join(', ')}. ` +
        'Defínalas en .env antes de iniciar.',
    );
  }
  if (!getAppPublicUrl()) {
    throw new Error(
      'APP_PUBLIC_URL debe ser una URL http:// o https:// válida.',
    );
  }
  if (!getMicrosoftConfig()) {
    throw new Error(
      'MICROSOFT_TENANT_ID y MICROSOFT_CLIENT_ID deben ser GUID válidos ' +
        '(formato xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).',
    );
  }
}
