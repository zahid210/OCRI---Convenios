import * as bcrypt from 'bcrypt';
import { Test } from '@nestjs/testing';
import { SeedUsersService } from './seed-users.service';
import { PrismaService } from '../prisma/prisma.service';

describe('SeedUsersService', () => {
  let service: SeedUsersService;
  const upsert = jest.fn();
  const findUnique = jest.fn();

  const seedKeys = [
    'AUTH_MODE',
    'SEED_ADMIN_PASSWORD',
    'SEED_ADMIN_EMAIL',
    'SEED_ADMIN_NAME',
  ];

  const original: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const key of seedKeys) {
      original[key] = process.env[key];
    }
  });

  afterAll(() => {
    for (const key of seedKeys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });

  beforeEach(async () => {
    for (const key of seedKeys) delete process.env[key];
    upsert.mockReset();
    findUnique.mockReset();
    findUnique.mockResolvedValue(null);
    const module = await Test.createTestingModule({
      providers: [
        SeedUsersService,
        {
          provide: PrismaService,
          useValue: { users: { upsert, findUnique } },
        },
      ],
    }).compile();
    service = module.get(SeedUsersService);
  });

  it('no toca la base si SEED_ADMIN_EMAIL está vacía', async () => {
    process.env.AUTH_MODE = 'microsoft';
    await service.onModuleInit();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('sincroniza la cuenta configurada en SEED_ADMIN_EMAIL con contraseña encriptada', async () => {
    process.env.SEED_ADMIN_EMAIL =
      'cooperacionyrelacionesinternacionales@uncp.edu.pe';
    process.env.SEED_ADMIN_PASSWORD = 'admin-unique-pass-1';

    await service.onModuleInit();

    expect(upsert).toHaveBeenCalledTimes(1);
    const call = (
      upsert.mock.calls[0] as [
        {
          where: { email: string };
          create: {
            email: string;
            name: string;
            role: string;
            password: string;
          };
          update: { password: string };
        },
      ]
    )[0];
    expect(call.where.email).toBe(
      'cooperacionyrelacionesinternacionales@uncp.edu.pe',
    );
    expect(call.create.name).toBe('OCRI - UNCP');
    expect(call.create.role).toBe('admin');
    await expect(
      bcrypt.compare('admin-unique-pass-1', call.create.password),
    ).resolves.toBe(true);
  });

  it('no reescribe si la credencial ya coincide (idempotencia)', async () => {
    process.env.SEED_ADMIN_EMAIL =
      'cooperacionyrelacionesinternacionales@uncp.edu.pe';
    process.env.SEED_ADMIN_PASSWORD = 'same-password';
    const hash = await bcrypt.hash('same-password', 4);
    findUnique.mockResolvedValue({ password: hash, is_active: true });

    await service.onModuleInit();

    expect(upsert).not.toHaveBeenCalled();
  });

  it('reemplaza el hash si la credencial difiere', async () => {
    process.env.SEED_ADMIN_EMAIL =
      'cooperacionyrelacionesinternacionales@uncp.edu.pe';
    process.env.SEED_ADMIN_PASSWORD = 'new-password';
    const oldHash = await bcrypt.hash('old-password', 4);
    findUnique.mockResolvedValue({ password: oldHash, is_active: true });

    await service.onModuleInit();

    expect(upsert).toHaveBeenCalledTimes(1);
    const call = (
      upsert.mock.calls[0] as [{ update: { password: string } }]
    )[0];
    await expect(
      bcrypt.compare('new-password', call.update.password),
    ).resolves.toBe(true);
  });

  it('habilita la cuenta única SSO sin contraseña cuando AUTH_MODE=microsoft', async () => {
    process.env.AUTH_MODE = 'microsoft';
    process.env.SEED_ADMIN_EMAIL =
      'cooperacionyrelacionesinternacionales@uncp.edu.pe';

    await service.onModuleInit();

    expect(upsert).toHaveBeenCalledTimes(1);
    const call = (
      upsert.mock.calls[0] as [
        {
          where: { email: string };
          create: {
            email: string;
            password: string | null;
            role: string;
            is_active: boolean;
          };
        },
      ]
    )[0];
    expect(call.where.email).toBe(
      'cooperacionyrelacionesinternacionales@uncp.edu.pe',
    );
    expect(call.create).toMatchObject({
      email: 'cooperacionyrelacionesinternacionales@uncp.edu.pe',
      password: null,
      role: 'admin',
      is_active: true,
    });
  });
});
