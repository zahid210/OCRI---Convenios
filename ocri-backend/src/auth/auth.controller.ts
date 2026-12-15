import {
  Controller,
  ForbiddenException,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  Get,
  Request,
} from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';
import { AuthService } from './auth.service';
import type { LoginContext } from './auth.service';
import { verifyBffInternalHeader } from './auth-config';
import { LoginDto } from './dto/login.dto';
import {
  MicrosoftAuthorizeDto,
  MicrosoftExchangeDto,
} from './dto/microsoft.dto';
import { Public } from './decorators/public.decorator';

export interface AuthenticatedUser {
  id: number;
  email: string;
  role: string;
  jti?: string;
  exp?: number;
}

interface RequestWithUser extends ExpressRequest {
  user: AuthenticatedUser;
}

/**
 * Extrae IP y User-Agent para la auditoría de sesión. La IP se toma de
 * `X-Forwarded-For` (el proxy del frontend reenvía la petición) y se recorta al
 * ancho de la columna; si no hay cabecera se usa la IP del socket.
 */
function clientContext(req: RequestWithUser): LoginContext {
  let ipCandidate: string | null = null;
  if (process.env.TRUST_PROXY === 'true') {
    const forwarded = req.headers['x-forwarded-for'];
    const rawForwarded = Array.isArray(forwarded)
      ? forwarded[forwarded.length - 1]
      : forwarded;
    const hops =
      rawForwarded
        ?.split(',')
        .map((h) => h.trim())
        .filter(Boolean) ?? [];
    ipCandidate = hops[hops.length - 1] || null;
  }
  if (!ipCandidate) {
    ipCandidate = req.socket?.remoteAddress || req.ip || null;
  }
  const userAgent = req.headers['user-agent'];
  return {
    ip: ipCandidate ? ipCandidate.slice(0, 45) : null,
    userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 255) : null,
  };
}

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @HttpCode(HttpStatus.OK)
  @Post('login')
  async login(@Body() loginDto: LoginDto, @Request() req: RequestWithUser) {
    return this.authService.login(loginDto, clientContext(req));
  }

  /** Métodos de ingreso habilitados (la pantalla /login decide qué mostrar). */
  @Public()
  @Get('providers')
  providers() {
    return this.authService.getProviders();
  }

  /**
   * Inicio de sesión con Microsoft. Estos dos endpoints los consume SOLO el
   * proxy BFF del frontend autenticado con `x-internal-auth` (HMAC con
   * `JWT_SECRET`); rechazan cualquier llamada directa no firmada.
   */
  @Public()
  @HttpCode(HttpStatus.OK)
  @Post('microsoft/authorize')
  microsoftAuthorize(
    @Body() dto: MicrosoftAuthorizeDto,
    @Request() req: RequestWithUser,
  ) {
    if (
      !verifyBffInternalHeader(
        req.headers['x-internal-auth'],
        'microsoft/authorize',
      )
    ) {
      throw new ForbiddenException('Acceso interno no autorizado.');
    }
    return this.authService.getMicrosoftAuthorizeUrl({
      state: dto.state,
      nonce: dto.nonce,
      codeChallenge: dto.code_challenge,
    });
  }

  @Public()
  @HttpCode(HttpStatus.OK)
  @Post('microsoft/exchange')
  async microsoftExchange(
    @Body() dto: MicrosoftExchangeDto,
    @Request() req: RequestWithUser,
  ) {
    if (
      !verifyBffInternalHeader(
        req.headers['x-internal-auth'],
        'microsoft/exchange',
      )
    ) {
      throw new ForbiddenException('Acceso interno no autorizado.');
    }
    return this.authService.loginWithMicrosoft(
      { code: dto.code, codeVerifier: dto.code_verifier, nonce: dto.nonce },
      clientContext(req),
    );
  }

  /**
   * Logout real: incrementa `token_version` para invalidar el JWT actual y
   * todos los emitidos para esta cuenta. El proxy del frontend invoca este
   * endpoint y luego vacía las cookies de sesión.
   */
  @HttpCode(HttpStatus.OK)
  @Post('logout')
  async logout(@Request() req: RequestWithUser) {
    await this.authService.revokeSession(
      req.user.id,
      clientContext(req),
      req.user.jti,
      req.user.exp,
    );
    return { message: 'Sesión cerrada correctamente.' };
  }

  @Get('me')
  getProfile(@Request() req: RequestWithUser): AuthenticatedUser {
    return {
      id: req.user.id,
      email: req.user.email,
      role: req.user.role,
    };
  }
}
