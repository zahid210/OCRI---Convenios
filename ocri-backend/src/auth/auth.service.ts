import {
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { UsersService } from '../users/users.service';
import { AuditService } from '../audit/audit.service';
import * as bcrypt from 'bcrypt';
import { LoginDto } from './dto/login.dto';
import { BCRYPT_ROUNDS } from './auth.constants';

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
  ) {}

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
    if (!user) {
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

    return user;
  }

  async login(loginDto: LoginDto, context: LoginContext = {}) {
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

      const payload = {
        sub: Number(user.id),
        email: user.email,
        role: user.role,
        // Contador de revocación: si cambia (logout, cambio de contraseña o de
        // rol), los tokens emitidos antes quedan inválidos al instante.
        token_version: user.token_version,
      };

      await this.audit.record({
        entity: 'auth',
        entityId: Number(user.id),
        action: 'LOGIN',
        actor: { id: Number(user.id), email: user.email, role: user.role },
        description: 'Inicio de sesión exitoso',
        ip: context.ip,
        userAgent: context.userAgent,
      });

      return {
        access_token: this.jwtService.sign(payload),
        user: {
          id: Number(user.id),
          name: user.name,
          email: user.email,
          role: user.role,
        },
      };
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

  /**
   * Revoca las sesiones activas de un usuario (logout). Incrementa
   * `token_version` para que cualquier JWT emitido con anterioridad deje de
   * validarse en el strategy.
   */
  async revokeSession(userId: number, context: LoginContext = {}) {
    await this.usersService.bumpTokenVersion(userId);

    const user = await this.usersService.findById(userId);
    await this.audit.record({
      entity: 'auth',
      entityId: userId,
      action: 'LOGOUT',
      actor: user
        ? { id: userId, email: user.email, role: user.role }
        : { id: userId },
      description: 'Cierre de sesión (tokens invalidados)',
      ip: context.ip,
      userAgent: context.userAgent,
    });
  }
}
