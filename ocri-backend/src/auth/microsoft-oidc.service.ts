import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { createPublicKey, verify as verifySignature } from 'node:crypto';
import type { JsonWebKey } from 'node:crypto';
import { getMicrosoftConfig, type MicrosoftConfig } from './auth-config';

/**
 * Códigos de error del inicio de sesión con Microsoft. Viajan en el campo
 * `error` de la respuesta para que el proxy del frontend muestre un mensaje
 * claro en /login sin exponer detalles técnicos.
 */
export type SsoErrorCode =
  | 'sso_disabled'
  | 'sso_invalid'
  | 'sso_domain'
  | 'sso_group'
  | 'sso_not_authorized'
  | 'sso_inactive'
  | 'sso_account_mismatch'
  | 'sso_unavailable';

export function ssoError(
  status: HttpStatus,
  code: SsoErrorCode,
  message: string,
): HttpException {
  return new HttpException({ message, error: code }, status);
}

/** Identidad verificada devuelta por Microsoft. */
export interface MicrosoftIdentity {
  oid: string;
  email: string;
  name: string | null;
}

interface IdTokenClaims {
  iss?: string;
  aud?: string | string[];
  tid?: string;
  oid?: string;
  sub?: string;
  exp?: number;
  nbf?: number;
  iat?: number;
  nonce?: string;
  name?: string;
  email?: string;
  preferred_username?: string;
  upn?: string;
  /** 0 = miembro del tenant; 1 = invitado externo B2B (guest). */
  acct?: number;
  groups?: string[];
  _claim_names?: Record<string, string>;
}

interface Jwk extends JsonWebKey {
  kid?: string;
  kty?: string;
  use?: string;
}

/** Tolerancia de reloj entre servidores (segundos). */
const CLOCK_SKEW_SECONDS = 300;
/** Vigencia de la caché de claves públicas de Microsoft. */
const JWKS_TTL_MS = 6 * 60 * 60 * 1000;
/** Tiempo mínimo entre recargas forzadas de claves (kid desconocido). */
const JWKS_MIN_REFRESH_MS = 60 * 1000;
const HTTP_TIMEOUT_MS = 10_000;

const base64UrlDecode = (part: string): Buffer =>
  Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/**
 * Cliente OpenID Connect para Microsoft Entra ID (flujo Authorization Code +
 * PKCE). Usa solo `fetch` y `node:crypto` nativos: sin dependencias nuevas.
 *
 * El `id_token` se verifica por completo en el servidor: firma RS256 contra las
 * claves públicas del tenant, emisor, audiencia, tenant, vigencia y `nonce`.
 */
@Injectable()
export class MicrosoftOidcService {
  private readonly logger = new Logger(MicrosoftOidcService.name);
  private jwksCache: { keys: Jwk[]; fetchedAt: number; tenant: string } | null =
    null;

  private config(): MicrosoftConfig {
    const cfg = getMicrosoftConfig();
    if (!cfg) {
      throw ssoError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'sso_disabled',
        'El inicio de sesión con Microsoft no está configurado.',
      );
    }
    return cfg;
  }

  /** URL de autorización de Microsoft (la abre el navegador del usuario). */
  buildAuthorizeUrl(params: {
    state: string;
    nonce: string;
    codeChallenge: string;
  }): string {
    const cfg = this.config();
    const url = new URL(
      `https://login.microsoftonline.com/${cfg.tenantId}/oauth2/v2.0/authorize`,
    );
    url.searchParams.set('client_id', cfg.clientId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', cfg.redirectUri);
    url.searchParams.set('response_mode', 'query');
    url.searchParams.set('scope', 'openid profile email');
    url.searchParams.set('state', params.state);
    url.searchParams.set('nonce', params.nonce);
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    // En equipos compartidos de la oficina: siempre permite elegir la cuenta.
    url.searchParams.set('prompt', 'select_account');
    return url.toString();
  }

  /** Canjea el código de autorización y devuelve la identidad verificada. */
  async exchangeCode(params: {
    code: string;
    codeVerifier: string;
    nonce: string;
  }): Promise<MicrosoftIdentity> {
    const cfg = this.config();
    const body = new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: cfg.redirectUri,
      code_verifier: params.codeVerifier,
      scope: 'openid profile email',
    });

    let response: Response;
    try {
      response = await fetch(
        `https://login.microsoftonline.com/${cfg.tenantId}/oauth2/v2.0/token`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body,
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        },
      );
    } catch (err) {
      this.logger.error(
        `No se pudo contactar a Microsoft: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw ssoError(
        HttpStatus.BAD_GATEWAY,
        'sso_unavailable',
        'No se pudo contactar con Microsoft. Intente nuevamente.',
      );
    }

    const payload = (await response.json().catch(() => ({}))) as {
      id_token?: string;
      error?: string;
      error_description?: string;
    };
    if (!response.ok || !payload.id_token) {
      // El detalle (AADSTS...) solo va al log del servidor.
      this.logger.warn(
        `Microsoft rechazó el canje del código: ${payload.error ?? response.status} ${payload.error_description?.split('\n')[0] ?? ''}`,
      );
      throw ssoError(
        HttpStatus.UNAUTHORIZED,
        'sso_invalid',
        'Microsoft no validó el inicio de sesión. Intente nuevamente.',
      );
    }

    return this.verifyIdToken(payload.id_token, params.nonce, cfg);
  }

  /** Verifica firma y claims del id_token y extrae la identidad. */
  async verifyIdToken(
    idToken: string,
    expectedNonce: string,
    cfg: MicrosoftConfig = this.config(),
  ): Promise<MicrosoftIdentity> {
    const invalid = (reason: string) => {
      this.logger.warn(`id_token rechazado: ${reason}`);
      return ssoError(
        HttpStatus.UNAUTHORIZED,
        'sso_invalid',
        'No se pudo validar la identidad devuelta por Microsoft.',
      );
    };

    const parts = idToken.split('.');
    if (parts.length !== 3) throw invalid('formato');
    const [headerB64, payloadB64, signatureB64] = parts;

    let header: { alg?: string; kid?: string };
    let claims: IdTokenClaims;
    try {
      header = JSON.parse(base64UrlDecode(headerB64).toString('utf8')) as {
        alg?: string;
        kid?: string;
      };
      claims = JSON.parse(
        base64UrlDecode(payloadB64).toString('utf8'),
      ) as IdTokenClaims;
    } catch {
      throw invalid('JSON');
    }

    // Solo RS256: evita ataques de cambio de algoritmo ("none", HS256).
    if (header.alg !== 'RS256' || !header.kid) throw invalid('alg/kid');

    const jwk = await this.findKey(cfg.tenantId, header.kid);
    if (!jwk) throw invalid('kid desconocido');

    let validSignature = false;
    try {
      const key = createPublicKey({ key: jwk, format: 'jwk' });
      validSignature = verifySignature(
        'RSA-SHA256',
        Buffer.from(`${headerB64}.${payloadB64}`),
        key,
        base64UrlDecode(signatureB64),
      );
    } catch {
      validSignature = false;
    }
    if (!validSignature) throw invalid('firma');

    const now = Math.floor(Date.now() / 1000);
    const expectedIssuer = `https://login.microsoftonline.com/${cfg.tenantId}/v2.0`;
    if (claims.iss !== expectedIssuer) throw invalid('iss');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(cfg.clientId)) throw invalid('aud');
    if (claims.tid?.toLowerCase() !== cfg.tenantId.toLowerCase()) {
      throw invalid('tid');
    }
    if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS < now)
      throw invalid('exp');
    if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_SECONDS > now)
      throw invalid('nbf');
    if (!expectedNonce || claims.nonce !== expectedNonce)
      throw invalid('nonce');
    if (!claims.oid) throw invalid('oid');
    // Rechazar cuentas invitadas externas (B2B guest) en el tenant.
    if (claims.acct === 1) {
      throw ssoError(
        HttpStatus.FORBIDDEN,
        'sso_domain',
        'No se permite el ingreso con cuentas invitadas externas.',
      );
    }

    const email = (
      claims.email ||
      claims.preferred_username ||
      claims.upn ||
      ''
    )
      .trim()
      .toLowerCase();
    if (!email || !email.includes('@') || email.includes('#ext#')) {
      throw invalid('sin correo institucional válido');
    }

    const domain = email.slice(email.lastIndexOf('@') + 1);
    if (!cfg.allowedDomains.includes(domain)) {
      throw ssoError(
        HttpStatus.FORBIDDEN,
        'sso_domain',
        'Solo se permite el ingreso con el correo institucional autorizado.',
      );
    }

    if (cfg.allowedGroupId) {
      const groups = Array.isArray(claims.groups) ? claims.groups : [];
      if (!groups.includes(cfg.allowedGroupId)) {
        if (claims._claim_names?.groups) {
          this.logger.warn(
            'El usuario pertenece a demasiados grupos (overage): Microsoft no envió la lista. Pida a OTI emitir solo los grupos asignados a la aplicación.',
          );
        }
        throw ssoError(
          HttpStatus.FORBIDDEN,
          'sso_group',
          'Su cuenta no pertenece al grupo autorizado de OCRI.',
        );
      }
    }

    return {
      oid: claims.oid.toLowerCase(),
      email,
      name: claims.name?.trim() || null,
    };
  }

  /** Busca la clave pública por `kid`, recargando el JWKS si hace falta. */
  private async findKey(tenant: string, kid: string): Promise<Jwk | null> {
    const now = Date.now();
    const cache = this.jwksCache;
    const fresh = Boolean(
      cache && cache.tenant === tenant && now - cache.fetchedAt < JWKS_TTL_MS,
    );
    const cached =
      fresh && cache ? cache.keys.find((k) => k.kid === kid) : undefined;
    if (cached) return cached;

    // Microsoft rota claves: ante un kid desconocido se recarga, pero con un
    // mínimo entre recargas para no amplificar abusos.
    if (fresh && cache && now - cache.fetchedAt < JWKS_MIN_REFRESH_MS) {
      return null;
    }

    let response: Response;
    try {
      response = await fetch(
        `https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`,
        { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) },
      );
    } catch {
      throw ssoError(
        HttpStatus.BAD_GATEWAY,
        'sso_unavailable',
        'No se pudo contactar con Microsoft. Intente nuevamente.',
      );
    }
    if (!response.ok) {
      throw ssoError(
        HttpStatus.BAD_GATEWAY,
        'sso_unavailable',
        'No se pudo contactar con Microsoft. Intente nuevamente.',
      );
    }
    const data = (await response.json()) as { keys?: Jwk[] };
    const keys = (data.keys ?? []).filter(
      (k) => k.kty === 'RSA' && (!k.use || k.use === 'sig'),
    );
    this.jwksCache = { keys, fetchedAt: now, tenant };
    return keys.find((k) => k.kid === kid) ?? null;
  }
}
