import { Injectable } from '@nestjs/common';

/** Tope defensivo en memoria (los tokens expiran en 8h y se purgan solos). */
const MAX_REVOKED_ENTRIES = 50_000;
/** Duración por defecto si un token no trae `exp` (8 horas). */
const DEFAULT_TTL_MS = 8 * 60 * 60 * 1000;

/**
 * Revocación individual por sesión (`jti`).
 *
 * Como todo el equipo de OCRI comparte una única cuenta institucional
 * (`cooperacionyrelacionesinternacionales@uncp.edu.pe`) en varias PCs a la vez,
 * cerrar sesión en una computadora revoca SOLO el `jti` de esa sesión sin
 * desconectar al resto de la oficina.
 */
@Injectable()
export class TokenRevocationService {
  private readonly revoked = new Map<string, number>();

  revoke(jti: string, expSeconds?: number): void {
    const now = Date.now();
    this.prune(now);
    const expiresAt =
      typeof expSeconds === 'number' && expSeconds * 1000 > now
        ? expSeconds * 1000
        : now + DEFAULT_TTL_MS;
    if (this.revoked.size >= MAX_REVOKED_ENTRIES && !this.revoked.has(jti)) {
      const oldest = this.revoked.keys().next();
      if (!oldest.done) this.revoked.delete(oldest.value);
    }
    this.revoked.set(jti, expiresAt);
  }

  isRevoked(jti: string): boolean {
    const expiresAt = this.revoked.get(jti);
    if (expiresAt === undefined) return false;
    if (expiresAt <= Date.now()) {
      this.revoked.delete(jti);
      return false;
    }
    return true;
  }

  private prune(now: number): void {
    for (const [jti, exp] of this.revoked.entries()) {
      if (exp <= now) this.revoked.delete(jti);
    }
  }
}
