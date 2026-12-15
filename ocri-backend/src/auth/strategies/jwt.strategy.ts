import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from '../../prisma/prisma.service';
import { JWT_AUDIENCE, JWT_ISSUER, JWT_SECRET } from '../jwt.config';
import { TokenRevocationService } from '../token-revocation.service';

export interface JwtPayload {
  sub: number;
  email: string;
  role: string;
  jti?: string;
  exp?: number;
  token_version?: number;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokenRevocation: TokenRevocationService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: JWT_SECRET,
      // Solo se aceptan tokens emitidos por esta API para este cliente: si el
      // mismo secreto se reutiliza en otro sistema, sus tokens no valen aquí.
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
  }

  async validate(payload: JwtPayload) {
    // Revalida contra la BD cada llamada: si el usuario fue eliminado o su rol
    // cambió, el token deja de reflejar el estado vigente (no quedarse con el
    // rol incrustado en el JWT, válido por 8h tras un cambio de permisos).
    const user = await this.prisma.users.findUnique({
      where: { id: BigInt(payload.sub) },
      select: {
        id: true,
        email: true,
        role: true,
        token_version: true,
        is_active: true,
      },
    });

    if (!user) {
      throw new UnauthorizedException('Usuario no autorizado.');
    }

    // Cuenta desactivada desde /users: se corta el acceso al instante.
    if (!user.is_active) {
      throw new UnauthorizedException('Cuenta desactivada.');
    }

    // Revocación de sesiones: si el token se firmó con una versión anterior a
    // la actual, la cuenta fue deslogueada o su contraseña/rol cambió y el JWT
    // queda invalidado al instante. Los tokens previos a esta columna se
    // interpretan como versión 0 para no tumbar sesiones en el despliegue.
    if (payload.jti && this.tokenRevocation.isRevoked(payload.jti)) {
      throw new UnauthorizedException(
        'Sesión cerrada. Inicie sesión nuevamente.',
      );
    }

    if ((payload.token_version ?? 0) !== user.token_version) {
      throw new UnauthorizedException(
        'Sesión revocada. Inicie sesión nuevamente.',
      );
    }

    return {
      id: Number(user.id),
      email: user.email,
      role: user.role,
      jti: payload.jti,
      exp: payload.exp,
    };
  }
}
