import { HttpStatus } from '@nestjs/common';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { MicrosoftOidcService } from './microsoft-oidc.service';

const TENANT_ID = '11111111-1111-1111-1111-111111111111';
const CLIENT_ID = '22222222-2222-2222-2222-222222222222';
const CLIENT_SECRET = 'super-secret-value';
const APP_PUBLIC_URL = 'https://ocri.uncp.edu.pe';

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

describe('MicrosoftOidcService', () => {
  const originalEnv: Record<string, string | undefined> = {};
  const envKeys = [
    'AUTH_MODE',
    'APP_PUBLIC_URL',
    'MICROSOFT_TENANT_ID',
    'MICROSOFT_CLIENT_ID',
    'MICROSOFT_CLIENT_SECRET',
    'ALLOWED_EMAIL_DOMAINS',
    'MICROSOFT_ALLOWED_GROUP_ID',
  ];

  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const publicJwk = {
    ...publicKey.export({ format: 'jwk' }),
    kid: 'test-kid-1',
    use: 'sig',
  };

  function signIdToken(
    claims: Record<string, unknown>,
    headerOverrides: Record<string, unknown> = {},
  ): string {
    const header = {
      alg: 'RS256',
      typ: 'JWT',
      kid: 'test-kid-1',
      ...headerOverrides,
    };
    const headB64 = b64url(JSON.stringify(header));
    const bodyB64 = b64url(JSON.stringify(claims));
    const sig = cryptoSign(
      'RSA-SHA256',
      Buffer.from(`${headB64}.${bodyB64}`),
      privateKey,
    );
    return `${headB64}.${bodyB64}.${sig.toString('base64url')}`;
  }

  function validClaims(overrides: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: `https://login.microsoftonline.com/${TENANT_ID}/v2.0`,
      aud: CLIENT_ID,
      tid: TENANT_ID,
      oid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      nonce: 'nonce-12345678901234567890123456789012',
      email: 'berna@uncp.edu.pe',
      name: 'Berna OCRI',
      exp: now + 3600,
      nbf: now - 10,
      ...overrides,
    };
  }

  let service: MicrosoftOidcService;
  let fetchSpy: jest.SpyInstance;

  beforeAll(() => {
    for (const k of envKeys) originalEnv[k] = process.env[k];
  });

  afterAll(() => {
    for (const k of envKeys) {
      if (originalEnv[k] === undefined) delete process.env[k];
      else process.env[k] = originalEnv[k];
    }
  });

  beforeEach(() => {
    process.env.AUTH_MODE = 'microsoft';
    process.env.APP_PUBLIC_URL = APP_PUBLIC_URL;
    process.env.MICROSOFT_TENANT_ID = TENANT_ID;
    process.env.MICROSOFT_CLIENT_ID = CLIENT_ID;
    process.env.MICROSOFT_CLIENT_SECRET = CLIENT_SECRET;
    process.env.ALLOWED_EMAIL_DOMAINS = 'uncp.edu.pe';
    delete process.env.MICROSOFT_ALLOWED_GROUP_ID;

    service = new MicrosoftOidcService();
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes('/discovery/v2.0/keys')) {
        return Promise.resolve(
          new Response(JSON.stringify({ keys: [publicJwk] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ error: 'unexpected_url' }), {
          status: 400,
        }),
      );
    });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('construye la URL de autorización single-tenant con PKCE S256 y prompt=select_account', () => {
    const url = new URL(
      service.buildAuthorizeUrl({
        state: 's'.repeat(32),
        nonce: 'n'.repeat(32),
        codeChallenge: 'c'.repeat(43),
      }),
    );

    expect(url.origin).toBe('https://login.microsoftonline.com');
    expect(url.pathname).toBe(`/${TENANT_ID}/oauth2/v2.0/authorize`);
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(
      `${APP_PUBLIC_URL}/api/auth/microsoft/callback`,
    );
    expect(url.searchParams.get('scope')).toBe('openid profile email');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('prompt')).toBe('select_account');
  });

  it('verifica un id_token RS256 válido y devuelve identidad normalizada', async () => {
    const token = signIdToken(validClaims({ email: '  Berna@UNCP.EDU.PE  ' }));
    const identity = await service.verifyIdToken(
      token,
      'nonce-12345678901234567890123456789012',
    );
    expect(identity).toEqual({
      oid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      email: 'berna@uncp.edu.pe',
      name: 'Berna OCRI',
    });
  });

  it('rechaza tokens con alg distinto de RS256 o firma alterada', async () => {
    const noneToken = signIdToken(validClaims(), { alg: 'none' });
    await expect(
      service.verifyIdToken(
        noneToken,
        'nonce-12345678901234567890123456789012',
      ),
    ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });

    const valid = signIdToken(validClaims());
    const tampered = `${valid.slice(0, -4)}AAAA`;
    await expect(
      service.verifyIdToken(tampered, 'nonce-12345678901234567890123456789012'),
    ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });
  });

  it('rechaza tokens de otro tenant, otra audiencia, vencidos o con nonce distinto', async () => {
    const wrongTenant = signIdToken(
      validClaims({ tid: '99999999-9999-9999-9999-999999999999' }),
    );
    await expect(
      service.verifyIdToken(
        wrongTenant,
        'nonce-12345678901234567890123456789012',
      ),
    ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });

    const wrongAud = signIdToken(validClaims({ aud: 'other-client' }));
    await expect(
      service.verifyIdToken(wrongAud, 'nonce-12345678901234567890123456789012'),
    ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });

    const expired = signIdToken(
      validClaims({ exp: Math.floor(Date.now() / 1000) - 600 }),
    );
    await expect(
      service.verifyIdToken(expired, 'nonce-12345678901234567890123456789012'),
    ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });

    const valid = signIdToken(validClaims());
    await expect(
      service.verifyIdToken(valid, 'otro-nonce-distinto-1234567890123456'),
    ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });
  });

  it('rechaza correos fuera del dominio institucional (sso_domain)', async () => {
    const external = signIdToken(validClaims({ email: 'alguien@gmail.com' }));
    const err = await service
      .verifyIdToken(external, 'nonce-12345678901234567890123456789012')
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ status: HttpStatus.FORBIDDEN });
    expect(
      (err as { getResponse: () => { error?: string } }).getResponse().error,
    ).toBe('sso_domain');
  });

  it('exige pertenencia al grupo Entra ID cuando MICROSOFT_ALLOWED_GROUP_ID está configurado', async () => {
    process.env.MICROSOFT_ALLOWED_GROUP_ID = 'group-ocri-123';

    const withoutGroup = signIdToken(validClaims({ groups: ['other-group'] }));
    const err = await service
      .verifyIdToken(withoutGroup, 'nonce-12345678901234567890123456789012')
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ status: HttpStatus.FORBIDDEN });
    expect(
      (err as { getResponse: () => { error?: string } }).getResponse().error,
    ).toBe('sso_group');

    const withGroup = signIdToken(validClaims({ groups: ['group-ocri-123'] }));
    const ok = await service.verifyIdToken(
      withGroup,
      'nonce-12345678901234567890123456789012',
    );
    expect(ok.email).toBe('berna@uncp.edu.pe');
  });

  it('rechaza cuentas invitadas externas (B2B guest acct=1 o #EXT#)', async () => {
    const guestClaim = signIdToken(validClaims({ acct: 1 }));
    await expect(
      service.verifyIdToken(
        guestClaim,
        'nonce-12345678901234567890123456789012',
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    const extEmail = signIdToken(
      validClaims({ email: 'user_gmail.com#EXT#@uncp.edu.pe' }),
    );
    await expect(
      service.verifyIdToken(extEmail, 'nonce-12345678901234567890123456789012'),
    ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });
  });
});
