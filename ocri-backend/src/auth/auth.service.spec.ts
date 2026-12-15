import { HttpStatus } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { MicrosoftOidcService } from './microsoft-oidc.service';
import { TokenRevocationService } from './token-revocation.service';
import { UsersService } from '../users/users.service';
import { AuditService } from '../audit/audit.service';

describe('AuthService · rate limiting de login (A-1)', () => {
  let service: AuthService;
  let findByEmail: jest.Mock;
  let findById: jest.Mock;
  let findByMicrosoftOid: jest.Mock;
  let recordLogin: jest.Mock;
  let bumpTokenVersion: jest.Mock;
  let exchangeCode: jest.Mock;
  let auditRecord: jest.Mock;
  let tokenRevocation: TokenRevocationService;
  let validHash: string;
  const savedAuthMode = process.env.AUTH_MODE;
  const savedTenant = process.env.MICROSOFT_TENANT_ID;
  const savedClient = process.env.MICROSOFT_CLIENT_ID;
  const savedSecret = process.env.MICROSOFT_CLIENT_SECRET;
  const savedAppUrl = process.env.APP_PUBLIC_URL;
  const savedAllowedEmails = process.env.ALLOWED_MICROSOFT_EMAILS;
  const savedSeedEmail = process.env.SEED_ADMIN_EMAIL;

  beforeAll(async () => {
    validHash = await bcrypt.hash('secret123', 4);
  });

  afterAll(() => {
    if (savedAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = savedAuthMode;
    if (savedTenant === undefined) delete process.env.MICROSOFT_TENANT_ID;
    else process.env.MICROSOFT_TENANT_ID = savedTenant;
    if (savedClient === undefined) delete process.env.MICROSOFT_CLIENT_ID;
    else process.env.MICROSOFT_CLIENT_ID = savedClient;
    if (savedSecret === undefined) delete process.env.MICROSOFT_CLIENT_SECRET;
    else process.env.MICROSOFT_CLIENT_SECRET = savedSecret;
    if (savedAppUrl === undefined) delete process.env.APP_PUBLIC_URL;
    else process.env.APP_PUBLIC_URL = savedAppUrl;
    if (savedAllowedEmails === undefined)
      delete process.env.ALLOWED_MICROSOFT_EMAILS;
    else process.env.ALLOWED_MICROSOFT_EMAILS = savedAllowedEmails;
    if (savedSeedEmail === undefined) delete process.env.SEED_ADMIN_EMAIL;
    else process.env.SEED_ADMIN_EMAIL = savedSeedEmail;
  });

  beforeEach(async () => {
    process.env.AUTH_MODE = 'local';
    delete process.env.MICROSOFT_TENANT_ID;
    delete process.env.MICROSOFT_CLIENT_ID;
    delete process.env.MICROSOFT_CLIENT_SECRET;
    delete process.env.APP_PUBLIC_URL;
    delete process.env.ALLOWED_MICROSOFT_EMAILS;
    delete process.env.SEED_ADMIN_EMAIL;

    findByEmail = jest.fn(() =>
      Promise.resolve({
        id: 1n,
        name: 'OCRI - UNCP',
        email: 'cooperacionyrelacionesinternacionales@uncp.edu.pe',
        password: validHash,
        role: 'admin',
        is_active: true,
        microsoft_oid: null,
        token_version: 0,
      }),
    );
    findById = jest.fn(() =>
      Promise.resolve({
        id: 1n,
        name: 'OCRI - UNCP',
        email: 'cooperacionyrelacionesinternacionales@uncp.edu.pe',
        role: 'admin',
      }),
    );
    findByMicrosoftOid = jest.fn(() => Promise.resolve(null));
    recordLogin = jest.fn(() => Promise.resolve());
    bumpTokenVersion = jest.fn(() => Promise.resolve());
    exchangeCode = jest.fn();
    auditRecord = jest.fn(() => Promise.resolve());
    tokenRevocation = new TokenRevocationService();

    const module = await Test.createTestingModule({
      providers: [
        AuthService,
        {
          provide: UsersService,
          useValue: {
            findByEmail,
            findById,
            findByMicrosoftOid,
            recordLogin,
            bumpTokenVersion,
          },
        },
        { provide: JwtService, useValue: { sign: jest.fn(() => 'jwt-token') } },
        { provide: AuditService, useValue: { record: auditRecord } },
        { provide: TokenRevocationService, useValue: tokenRevocation },
        {
          provide: MicrosoftOidcService,
          useValue: {
            buildAuthorizeUrl: jest.fn(
              () => 'https://login.microsoftonline.com/test',
            ),
            exchangeCode,
          },
        },
      ],
    }).compile();

    service = module.get(AuthService);
  });

  it('bloquea tras 10 intentos fallidos desde la misma IP y correo (429)', async () => {
    for (let i = 0; i < 10; i++) {
      await expect(
        service.login(
          { email: 'admin@uncp.edu.pe', password: 'wrong' },
          { ip: '10.0.0.1' },
        ),
      ).rejects.toThrow('Credenciales inválidas');
    }

    await expect(
      service.login(
        { email: 'admin@uncp.edu.pe', password: 'wrong' },
        { ip: '10.0.0.1' },
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
  });

  it('bloquea tras 20 intentos fallidos aunque rote X-Forwarded-For', async () => {
    for (let i = 0; i < 20; i++) {
      await expect(
        service.login(
          { email: 'admin@uncp.edu.pe', password: 'wrong' },
          { ip: `10.0.0.${i + 1}` },
        ),
      ).rejects.toThrow('Credenciales inválidas');
    }

    await expect(
      service.login(
        { email: 'admin@uncp.edu.pe', password: 'wrong' },
        { ip: '10.0.0.99' },
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
  });

  it('limpia los intentos fallidos cuando el login es exitoso', async () => {
    for (let i = 0; i < 5; i++) {
      await expect(
        service.login(
          { email: 'admin@uncp.edu.pe', password: 'wrong' },
          { ip: '10.0.0.1' },
        ),
      ).rejects.toThrow('Credenciales inválidas');
    }

    const res = await service.login(
      { email: 'admin@uncp.edu.pe', password: 'secret123' },
      { ip: '10.0.0.1' },
    );
    expect(res.access_token).toBe('jwt-token');

    for (let i = 0; i < 10; i++) {
      await expect(
        service.login(
          { email: 'admin@uncp.edu.pe', password: 'wrong' },
          { ip: '10.0.0.1' },
        ),
      ).rejects.toThrow('Credenciales inválidas');
    }
  });

  it('bloquea password spraying desde la misma IP tras 20 intentos en correos distintos (429)', async () => {
    for (let i = 0; i < 20; i++) {
      await expect(
        service.login(
          { email: `user${i}@uncp.edu.pe`, password: 'wrong' },
          { ip: '10.0.0.50' },
        ),
      ).rejects.toThrow('Credenciales inválidas');
    }

    await expect(
      service.login(
        { email: 'otro@uncp.edu.pe', password: 'wrong' },
        { ip: '10.0.0.50' },
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
  });

  describe('Microsoft SSO y lista blanca de OCRI', () => {
    beforeEach(() => {
      process.env.AUTH_MODE = 'microsoft';
      process.env.MICROSOFT_TENANT_ID = '11111111-1111-1111-1111-111111111111';
      process.env.MICROSOFT_CLIENT_ID = '22222222-2222-2222-2222-222222222222';
      process.env.MICROSOFT_CLIENT_SECRET = 'secret';
      process.env.APP_PUBLIC_URL = 'https://ocri.uncp.edu.pe';
      process.env.ALLOWED_EMAIL_DOMAINS = 'uncp.edu.pe';
      process.env.ALLOWED_MICROSOFT_EMAILS =
        'cooperacionyrelacionesinternacionales@uncp.edu.pe';
    });

    it('bloquea el login con contraseña (403) cuando AUTH_MODE=microsoft', async () => {
      await expect(
        service.login({ email: 'admin@uncp.edu.pe', password: 'secret123' }),
      ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    });

    it('rechaza correos @uncp.edu.pe que no estén dados de alta en OCRI (p. ej. estudiantes)', async () => {
      exchangeCode.mockResolvedValue({
        oid: 'student-oid-1',
        email: 'e_2022200420g@uncp.edu.pe',
        name: 'Estudiante UNCP',
      });
      findByEmail.mockResolvedValueOnce(null);

      const err = await service
        .loginWithMicrosoft({
          code: 'code-1234567890',
          codeVerifier: 'v'.repeat(43),
          nonce: 'n'.repeat(32),
        })
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ status: HttpStatus.FORBIDDEN });
      expect(
        (err as { getResponse: () => { error?: string } }).getResponse().error,
      ).toBe('sso_not_authorized');
      expect(recordLogin).not.toHaveBeenCalled();
    });

    it('rechaza cuentas desactivadas (sso_inactive) y discordancia de microsoft_oid', async () => {
      exchangeCode.mockResolvedValue({
        oid: 'oid-1',
        email: 'cooperacionyrelacionesinternacionales@uncp.edu.pe',
        name: 'OCRI - UNCP',
      });
      findByEmail.mockResolvedValueOnce({
        id: 1n,
        name: 'OCRI - UNCP',
        email: 'cooperacionyrelacionesinternacionales@uncp.edu.pe',
        password: null,
        role: 'admin',
        is_active: false,
        microsoft_oid: null,
        token_version: 0,
      });

      const inactiveErr = await service
        .loginWithMicrosoft({
          code: 'code-1234567890',
          codeVerifier: 'v'.repeat(43),
          nonce: 'n'.repeat(32),
        })
        .catch((e: unknown) => e);
      expect(inactiveErr).toMatchObject({ status: HttpStatus.FORBIDDEN });
      expect(
        (inactiveErr as { getResponse: () => { error?: string } }).getResponse()
          .error,
      ).toBe('sso_inactive');

      findByEmail.mockResolvedValueOnce({
        id: 1n,
        name: 'OCRI - UNCP',
        email: 'cooperacionyrelacionesinternacionales@uncp.edu.pe',
        password: null,
        role: 'admin',
        is_active: true,
        microsoft_oid: 'otro-oid-distinto',
        token_version: 0,
      });

      const mismatchErr = await service
        .loginWithMicrosoft({
          code: 'code-1234567890',
          codeVerifier: 'v'.repeat(43),
          nonce: 'n'.repeat(32),
        })
        .catch((e: unknown) => e);
      expect(mismatchErr).toMatchObject({ status: HttpStatus.FORBIDDEN });
      expect(
        (mismatchErr as { getResponse: () => { error?: string } }).getResponse()
          .error,
      ).toBe('sso_account_mismatch');
    });

    it('vincula microsoft_oid en el primer ingreso y emite el JWT de sesión', async () => {
      exchangeCode.mockResolvedValue({
        oid: 'oid-ocri-1',
        email: 'cooperacionyrelacionesinternacionales@uncp.edu.pe',
        name: 'OCRI - UNCP',
      });

      const res = await service.loginWithMicrosoft({
        code: 'code-1234567890',
        codeVerifier: 'v'.repeat(43),
        nonce: 'n'.repeat(32),
      });

      expect(res.access_token).toBe('jwt-token');
      expect(res.user.email).toBe(
        'cooperacionyrelacionesinternacionales@uncp.edu.pe',
      );
      expect(recordLogin).toHaveBeenCalledWith(1, 'oid-ocri-1');
    });

    it('revoca solo la sesión (jti) al cerrar sesión sin afectar otras PCs compartidas', async () => {
      await service.revokeSession(1, { ip: '10.0.0.1' }, 'session-pc-1');
      expect(tokenRevocation.isRevoked('session-pc-1')).toBe(true);
      expect(tokenRevocation.isRevoked('session-pc-2')).toBe(false);
      expect(bumpTokenVersion).not.toHaveBeenCalled();
    });

    it('aplica rate limiting por IP en intentos fallidos de loginWithMicrosoft (429)', async () => {
      exchangeCode.mockResolvedValue({
        oid: 'ext-oid',
        email: 'otro@uncp.edu.pe',
        name: 'No autorizado',
      });

      for (let i = 0; i < 20; i++) {
        await expect(
          service.loginWithMicrosoft(
            {
              code: 'code-1234567890',
              codeVerifier: 'v'.repeat(43),
              nonce: 'n'.repeat(32),
            },
            { ip: '10.0.0.77' },
          ),
        ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
      }

      await expect(
        service.loginWithMicrosoft(
          {
            code: 'code-1234567890',
            codeVerifier: 'v'.repeat(43),
            nonce: 'n'.repeat(32),
          },
          { ip: '10.0.0.77' },
        ),
      ).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });
    });
  });
});
