import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import { UsersService } from '../users/users.service';
import { AuditService } from '../audit/audit.service';
import * as bcrypt from 'bcrypt';
import { LoginDto } from './dto/login.dto';
import { BCRYPT_ROUNDS } from './auth.constants';
import {
  isAllowedMicrosoftEmail,
  isLocalLoginEnabled,
  isMicrosoftLoginEnabled,
} from './auth-config';
import { MicrosoftOidcService, ssoError } from './microsoft-oidc.service';
import { TokenRevocationService } from './token-revocation.service';

/** Datos mínimos de una cuenta para emitir la sesión. */
interface SessionUser {
  id: bigint;
  name: string;
  email: string;
  role: string;
  token_version: number;
}

/** Contexto de la petición para enriquecer la auditoría de sesión. */
export interface LoginContext {
  ip?: string | null;
  userAgent?: string | null;
}

/** Ventana y tope de intentos fallidos de inicio de sesión por IP/correo. */
const LOGIN_RATE_WINDOW_MS = 60_000;
const LOGIN_GLOBAL_IP_MAX_FAILED_ATTEMPTS = 20;
const LOGIN_MAX_FAILED_ATTEMPTS = 10;
const LOGIN_EMAIL_MAX_FAILED_ATTEMPTS = 20;
const MAX_RATE_ENTRIES = 5000;

@Injectable()
export class AuthService {
  private readonly failedAttempts = new Map<string, number[]>();
  private readonly ipAttempts = new Map<string, number[]>();

  constructor(
    private readonly usersService: UsersService,
    private readonly jwtService: JwtService,
    private readonly audit: AuditService,
    private readonly microsoft: MicrosoftOidcService,
    private readonly tokenRevocation: TokenRevocationService,
  ) {}

  /** Proveedores de inicio de sesión habilitados (lo consume /login). */
  getProviders() {
    return {
      local: isLocalLoginEnabled(),
      microsoft: isMicrosoftLoginEnabled(),
    };
  }

  private pruneExpired(map: Map<string, number[]>, now: number): void {
    for (const [k, list] of map.entries()) {
      const fresh = list.filter((ts) => now - ts < LOGIN_RATE_WINDOW_MS);
      if (fresh.length === 0) {
        map.delete(k);
      } else if (fresh.length !== list.length) {
        map.set(k, fresh);
      }
    }
  }

  private checkRateLimit(
    map: Map<string, number[]>,
    key: string,
    maxAttempts: number,
  ): void {
    const now = Date.now();
    const recent = (map.get(key) ?? []).filter(
      (ts) => now - ts < LOGIN_RATE_WINDOW_MS,
    );
    if (recent.length === 0) {
      map.delete(key);
    } else {
      map.set(key, recent);
    }
    if (recent.length >= maxAttempts) {
      throw new HttpException(
        'Demasiados intentos de inicio de sesión. Intente nuevamente en un minuto.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (map.size >= MAX_RATE_ENTRIES && !map.has(key)) {
      this.pruneExpired(map, now);
      if (map.size >= MAX_RATE_ENTRIES) {
        throw new HttpException(
          'Demasiados intentos de inicio de sesión. Intente nuevamente en un minuto.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
  }

  private recordFailedAttempt(map: Map<string, number[]>, key: string): void {
    const now = Date.now();
    if (map.size >= MAX_RATE_ENTRIES) {
      this.pruneExpired(map, now);
    }
    if (map.size >= MAX_RATE_ENTRIES && !map.has(key)) {
      return;
    }
    const recent = (map.get(key) ?? []).filter(
      (ts) => now - ts < LOGIN_RATE_WINDOW_MS,
    );
    recent.push(now);
    map.delete(key);
    map.set(key, recent);
  }

  // Hash de relleno: se compara cuando el email no existe para que el tiempo de
  // respuesta sea idéntico al del flujo real (mismo costo bcrypt). Esto evita
  // que un atacante pueda enumerar usuarios midiendo la latencia del login.
  private static readonly DUMMY_HASH = (() => {
    // Se reutiliza el costo configurado; el contenido del hash es irrelevante.
    const salt = bcrypt.genSaltSync(BCRYPT_ROUNDS);
    return bcrypt.hashSync('dummy-password-timing', salt);
  })();

  // Normaliza el correo (trim + minúsculas) para que el alta y el login
  // coincidan siempre, evitando duplicados por espacios/caja.
  private static normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  async validateUser(email: string, pass: string) {
    const normalizedEmail = AuthService.normalizeEmail(email);
    const user = await this.usersService.findByEmail(normalizedEmail);
    // Cuentas sin contraseña local (solo Microsoft) siguen el mismo camino que
    // un correo inexistente: mismo costo bcrypt y mismo mensaje.
    if (!user || !user.password) {
      // Compara contra un hash ficticio para igualar la duración del camino real.
      await bcrypt.compare(pass, AuthService.DUMMY_HASH);
      throw new UnauthorizedException('Credenciales inválidas');
    }

    // Normaliza el prefijo $2y$ generado por PHP (Laravel) a $2b$ para Node.js
    const formattedHash = user.password.replace(/^\$2y\$/, '$2b$');
    const isPasswordValid = await bcrypt.compare(pass, formattedHash);

    if (!isPasswordValid) {
      throw new UnauthorizedException('Credenciales inválidas');
    }

    // Solo se revela tras una contraseña correcta (no permite enumerar).
    if (user.is_active === false) {
      throw new UnauthorizedException(
        'La cuenta está desactivada. Contacte al administrador de OCRI.',
      );
    }

    return user;
  }

  /** Firma el JWT de la sesión (idéntico para contraseña y Microsoft). */
  private issueSession(user: SessionUser) {
    const payload = {
      sub: Number(user.id),
      email: user.email,
      role: user.role,
      // Identificador único de sesión: permite cerrar sesión en una PC sin
      // desconectar a los demás equipos que usan la cuenta compartida de OCRI.
      jti: randomUUID(),
      // Contador de revocación global (cambio de contraseña o desactivación).
      token_version: user.token_version,
    };
    return {
      access_token: this.jwtService.sign(payload),
      user: {
        id: Number(user.id),
        name: user.name,
        email: user.email,
        role: user.role,
      },
    };
  }

  async login(loginDto: LoginDto, context: LoginContext = {}) {
    if (!isLocalLoginEnabled()) {
      throw new ForbiddenException(
        'El ingreso con contraseña está deshabilitado. Use "Iniciar sesión con Microsoft" con su correo institucional.',
      );
    }
    const email = AuthService.normalizeEmail(loginDto.email);
    const clientIp = context.ip ?? 'unknown';
    const globalIpKey = `ip:${clientIp}`;
    const ipKey = `ip:${clientIp}:${email}`;
    const emailKey = `email:${email}`;
    this.checkRateLimit(
      this.ipAttempts,
      globalIpKey,
      LOGIN_GLOBAL_IP_MAX_FAILED_ATTEMPTS,
    );
    this.checkRateLimit(this.failedAttempts, ipKey, LOGIN_MAX_FAILED_ATTEMPTS);
    this.checkRateLimit(
      this.failedAttempts,
      emailKey,
      LOGIN_EMAIL_MAX_FAILED_ATTEMPTS,
    );

    try {
      const user = await this.validateUser(email, loginDto.password);
      // No se limpia `globalIpKey`: evita que un atacante con una cuenta válida
      // reinicie el contador global de su IP entre ciclos de password spraying.
      this.failedAttempts.delete(ipKey);
      this.failedAttempts.delete(emailKey);

      await this.usersService.recordLogin(Number(user.id));

      await this.audit.record({
        entity: 'auth',
        entityId: Number(user.id),
        action: 'LOGIN',
        actor: { id: Number(user.id), email: user.email, role: user.role },
        description: 'Inicio de sesión exitoso',
        ip: context.ip,
        userAgent: context.userAgent,
      });

      return this.issueSession(user);
    } catch (err) {
      this.recordFailedAttempt(this.ipAttempts, globalIpKey);
      this.recordFailedAttempt(this.failedAttempts, ipKey);
      this.recordFailedAttempt(this.failedAttempts, emailKey);
      // Registra también los intentos fallidos para detectar fuerza bruta o
      // abuso del endpoint (sin revelar si el correo existe o no).
      await this.audit.record({
        entity: 'auth',
        action: 'LOGIN',
        actor: { email },
        description: 'Inicio de sesión fallido',
        ip: context.ip,
        userAgent: context.userAgent,
      });
      throw err;
    }
  }

  /** URL de Microsoft a la que el proxy redirige el navegador. */
  getMicrosoftAuthorizeUrl(params: {
    state: string;
    nonce: string;
    codeChallenge: string;
  }): { url: string } {
    if (!isMicrosoftLoginEnabled()) {
      throw ssoError(
        HttpStatus.FORBIDDEN,
        'sso_disabled',
        'El inicio de sesión con Microsoft no está habilitado.',
      );
    }
    return { url: this.microsoft.buildAuthorizeUrl(params) };
  }

  /**
   * Inicio de sesión con Microsoft. La identidad la garantiza Microsoft, pero
   * el ACCESO lo decide OCRI: solo entran las cuentas registradas y activas en
   * /users (lista blanca). No hay auto-registro: un estudiante o personal de
   * otra oficina con correo @uncp.edu.pe válido recibe 403.
   */
  async loginWithMicrosoft(
    params: { code: string; codeVerifier: string; nonce: string },
    context: LoginContext = {},
  ) {
    if (!isMicrosoftLoginEnabled()) {
      throw ssoError(
        HttpStatus.FORBIDDEN,
        'sso_disabled',
        'El inicio de sesión con Microsoft no está habilitado.',
      );
    }

    const clientIp = context.ip ?? 'unknown';
    const ssoIpKey = `sso-ip:${clientIp}`;
    this.checkRateLimit(
      this.ipAttempts,
      ssoIpKey,
      LOGIN_GLOBAL_IP_MAX_FAILED_ATTEMPTS,
    );

    let identityEmail: string | undefined;
    try {
      const identity = await this.microsoft.exchangeCode(params);
      identityEmail = identity.email;

      if (!isAllowedMicrosoftEmail(identity.email)) {
        throw ssoError(
          HttpStatus.FORBIDDEN,
          'sso_not_authorized',
          `La cuenta ${identity.email} no está autorizada para ingresar al sistema OCRI.`,
        );
      }

      const byOid = await this.usersService.findByMicrosoftOid(identity.oid);
      const user =
        byOid ?? (await this.usersService.findByEmail(identity.email));

      if (!user) {
        throw ssoError(
          HttpStatus.FORBIDDEN,
          'sso_not_authorized',
          `La cuenta ${identity.email} no está autorizada para ingresar al sistema OCRI.`,
        );
      }
      // Cuenta vinculada a OTRA identidad de Microsoft (p. ej. correo
      // reasignado): no se permite tomar la cuenta.
      if (user.microsoft_oid && user.microsoft_oid !== identity.oid) {
        throw ssoError(
          HttpStatus.FORBIDDEN,
          'sso_account_mismatch',
          'La cuenta de OCRI está vinculada a otra identidad de Microsoft. Contacte al administrador.',
        );
      }
      if (user.is_active === false) {
        throw ssoError(
          HttpStatus.FORBIDDEN,
          'sso_inactive',
          'Su cuenta de OCRI está desactivada. Contacte al administrador.',
        );
      }

      await this.usersService.recordLogin(
        Number(user.id),
        user.microsoft_oid ? undefined : identity.oid,
      );

      await this.audit.record({
        entity: 'auth',
        entityId: Number(user.id),
        action: 'LOGIN',
        actor: { id: Number(user.id), email: user.email, role: user.role },
        description: user.microsoft_oid
          ? 'Inicio de sesión exitoso (Microsoft)'
          : 'Inicio de sesión exitoso (Microsoft, cuenta vinculada)',
        ip: context.ip,
        userAgent: context.userAgent,
      });

      return this.issueSession(user);
    } catch (err) {
      this.recordFailedAttempt(this.ipAttempts, ssoIpKey);
      const code =
        err instanceof HttpException
          ? ((err.getResponse() as { error?: string }).error ?? '')
          : '';
      await this.audit.record({
        entity: 'auth',
        action: 'LOGIN',
        actor: identityEmail ? { email: identityEmail } : undefined,
        description: `Inicio de sesión con Microsoft rechazado${code ? ` (${code})` : ''}`,
        ip: context.ip,
        userAgent: context.userAgent,
      });
      throw err;
    }
  }

  /**
   * Revoca la sesión actual (logout). Si el JWT trae `jti`, invalida SOLO esa
   * sesión para que cerrar sesión en una PC no desconecte al resto del equipo
   * que comparte el correo oficial de OCRI; si es un token antiguo sin `jti`,
   * recurre a `token_version`.
   */
  async revokeSession(
    userId: number,
    context: LoginContext = {},
    jti?: string,
    exp?: number,
  ) {
    if (jti) {
      this.tokenRevocation.revoke(jti, exp);
    } else {
      await this.usersService.bumpTokenVersion(userId);
    }

    const user = await this.usersService.findById(userId);
    await this.audit.record({
      entity: 'auth',
      entityId: userId,
      action: 'LOGOUT',
      actor: user
        ? { id: userId, email: user.email, role: user.role }
        : { id: userId },
      description: jti
        ? 'Cierre de sesión (sesión individual revocada)'
        : 'Cierre de sesión (tokens invalidados)',
      ip: context.ip,
      userAgent: context.userAgent,
    });
  }
}
