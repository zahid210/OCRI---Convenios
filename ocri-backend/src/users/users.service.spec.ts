import { BadRequestException, ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { UsersService } from './users.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';

jest.mock('bcrypt', () => ({
  hash: jest.fn(() => Promise.resolve('$2b$12$hashed_mock')),
}));

describe('UsersService', () => {
  let service: UsersService;

  const prisma = {
    users: {
      count: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
  };

  const audit = {
    record: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    prisma.$transaction.mockImplementation(
      (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma),
    );

    const module = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: audit },
      ],
    }).compile();

    service = module.get(UsersService);
  });

  describe('findAll', () => {
    it('limita per_page a 100 y excluye el hash de contraseña', async () => {
      prisma.users.count.mockResolvedValue(1);
      prisma.users.findMany.mockResolvedValue([
        {
          id: 1n,
          name: 'Admin',
          email: 'admin@uncp.edu.pe',
          role: 'admin',
          created_at: new Date(),
          updated_at: new Date(),
        },
      ]);

      const res = await service.findAll({ page: 1, per_page: 500 });

      expect(prisma.users.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 100,
        }),
      );
      const selectArg = (
        prisma.users.findMany.mock.calls[0] as [
          { select: Record<string, boolean> },
        ]
      )[0].select;
      expect(selectArg.password).toBeUndefined();
      expect(res.meta.per_page).toBe(100);
    });
  });

  describe('create', () => {
    it('normaliza el email, hashea con bcrypt y crea el usuario', async () => {
      prisma.users.findUnique.mockResolvedValue(null);
      prisma.users.create.mockResolvedValue({
        id: 5n,
        name: 'Operador',
        email: 'operador@uncp.edu.pe',
        role: 'procesador',
        created_at: new Date(),
        updated_at: new Date(),
      });

      const created = await service.create({
        name: 'Operador',
        email: '  Operador@UNCP.EDU.PE ',
        password: 'Password123!',
        role: 'procesador',
      });

      expect(bcrypt.hash).toHaveBeenCalledWith('Password123!', 12);
      const createArg = (
        prisma.users.create.mock.calls[0] as [
          { data: { email: string; password: string } },
        ]
      )[0];
      expect(createArg.data.email).toBe('operador@uncp.edu.pe');
      expect(createArg.data.password).toBe('$2b$12$hashed_mock');
      expect(created).toMatchObject({
        id: 5,
        email: 'operador@uncp.edu.pe',
      });
    });

    it('rechaza email duplicado por findUnique y por carrera P2002', async () => {
      prisma.users.findUnique.mockResolvedValue({ id: 1n });
      await expect(
        service.create({
          name: 'Dup',
          email: 'dup@uncp.edu.pe',
          password: 'Password123!',
          role: 'viewer',
        }),
      ).rejects.toThrow(ConflictException);

      prisma.users.findUnique.mockResolvedValue(null);
      prisma.users.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique', {
          code: 'P2002',
          clientVersion: '7.10.0',
        }),
      );

      await expect(
        service.create({
          name: 'Dup',
          email: 'dup@uncp.edu.pe',
          password: 'Password123!',
          role: 'viewer',
        }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('update', () => {
    it('rota token_version al cambiar rol, email o contraseña', async () => {
      prisma.users.findUnique.mockResolvedValueOnce({
        id: 2n,
        name: 'User',
        email: 'u@uncp.edu.pe',
        role: 'viewer',
      });
      prisma.users.update.mockResolvedValue({
        id: 2n,
        name: 'User',
        email: 'u@uncp.edu.pe',
        role: 'asistente',
        created_at: new Date(),
        updated_at: new Date(),
      });

      await service.update(2, {
        role: 'asistente',
        password: 'NewPassword123!',
      });

      const updateArg = (
        prisma.users.update.mock.calls[0] as [
          { data: { role?: string; token_version?: { increment: number } } },
        ]
      )[0];
      expect(updateArg.data.role).toBe('asistente');
      expect(updateArg.data.token_version).toEqual({ increment: 1 });
    });

    it('impide degradar al último administrador del sistema', async () => {
      prisma.users.findUnique.mockResolvedValue({
        id: 1n,
        name: 'Root',
        email: 'root@uncp.edu.pe',
        role: 'admin',
      });
      prisma.$queryRaw.mockResolvedValue([{ id: 1n }]);

      await expect(service.update(1, { role: 'viewer' })).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.users.update).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('impide auto-eliminación y eliminación del último administrador', async () => {
      await expect(service.remove(1, 1)).rejects.toThrow(BadRequestException);

      prisma.users.findUnique.mockResolvedValue({
        id: 1n,
        name: 'Root',
        email: 'root@uncp.edu.pe',
        role: 'admin',
      });
      prisma.$queryRaw.mockResolvedValue([{ id: 1n }]);

      await expect(service.remove(1, 99)).rejects.toThrow(BadRequestException);
      expect(prisma.users.delete).not.toHaveBeenCalled();
    });

    it('permite eliminar un administrador cuando hay 2 o más administradores', async () => {
      prisma.users.findUnique.mockResolvedValue({
        id: 2n,
        name: 'Admin 2',
        email: 'admin2@uncp.edu.pe',
        role: 'admin',
      });
      prisma.$queryRaw.mockResolvedValue([{ id: 1n }, { id: 2n }]);
      prisma.users.delete.mockResolvedValue({});

      const res = await service.remove(2, 1);

      expect(prisma.users.delete).toHaveBeenCalledWith({ where: { id: 2n } });
      expect(res.message).toContain('Admin 2');
    });
  });

  describe('SSO Microsoft (cuentas sin contraseña y desactivación)', () => {
    const savedMode = process.env.AUTH_MODE;
    const savedDomains = process.env.ALLOWED_EMAIL_DOMAINS;
    afterEach(() => {
      if (savedMode === undefined) delete process.env.AUTH_MODE;
      else process.env.AUTH_MODE = savedMode;
      if (savedDomains === undefined) delete process.env.ALLOWED_EMAIL_DOMAINS;
      else process.env.ALLOWED_EMAIL_DOMAINS = savedDomains;
    });

    it('permite crear usuario SSO sin contraseña en AUTH_MODE=microsoft y rechaza dominio externo', async () => {
      process.env.AUTH_MODE = 'microsoft';
      process.env.ALLOWED_EMAIL_DOMAINS = 'uncp.edu.pe';
      prisma.users.findUnique.mockResolvedValue(null);
      prisma.users.create.mockResolvedValue({
        id: 5n,
        name: 'Personal OCRI',
        email: 'personal@uncp.edu.pe',
        role: 'procesador',
        is_active: true,
        microsoft_oid: null,
        last_login_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      });

      const created = await service.create({
        name: 'Personal OCRI',
        email: 'personal@uncp.edu.pe',
        role: 'procesador',
      });
      expect(created.microsoft_linked).toBe(false);
      const createArg = (
        prisma.users.create.mock.calls[0] as [
          { data: { password: string | null } },
        ]
      )[0];
      expect(createArg.data.password).toBeNull();

      await expect(
        service.create({
          name: 'Externo',
          email: 'externo@gmail.com',
          role: 'viewer',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('impide auto-desactivación y desactivar al último admin activo', async () => {
      await expect(
        service.update(1, { is_active: false }, undefined, 1),
      ).rejects.toThrow(BadRequestException);

      prisma.users.findUnique.mockResolvedValue({
        id: 1n,
        name: 'Root',
        email: 'root@uncp.edu.pe',
        role: 'admin',
        is_active: true,
      });
      prisma.$queryRaw.mockResolvedValue([{ id: 1n }]);

      await expect(
        service.update(1, { is_active: false }, undefined, 99),
      ).rejects.toThrow(BadRequestException);
    });
  });
});
