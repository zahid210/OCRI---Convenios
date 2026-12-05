import { HttpStatus } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { UsersService } from '../users/users.service';
import { AuditService } from '../audit/audit.service';

describe('AuthService · rate limiting de login (A-1)', () => {
  let service: AuthService;
  let findByEmail: jest.Mock;
  let validHash: string;

  beforeAll(async () => {
    validHash = await bcrypt.hash('secret123', 4);
  });

  beforeEach(async () => {
    findByEmail = jest.fn(() =>
      Promise.resolve({
        id: 1n,
        name: 'Admin',
        email: 'admin@uncp.edu.pe',
        password: validHash,
        role: 'admin',
        token_version: 0,
      }),
    );

    const module = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UsersService, useValue: { findByEmail } },
        { provide: JwtService, useValue: { sign: jest.fn(() => 'jwt-token') } },
        { provide: AuditService, useValue: { record: jest.fn() } },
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
});
