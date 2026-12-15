import { Test } from '@nestjs/testing';
import { AgreementsService } from './agreements.service';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../common/storage/storage.service';

function agreementRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1n,
    tramite_code: '013-2021',
    title: 'CONVENIO DE PRUEBA',
    name: null,
    resolution_number: 'R-001',
    validity_status: 'VIGENTE',
    process_status: 'PUBLICADO',
    start_date: new Date('2021-01-01'),
    end_date: new Date('2030-01-01'),
    institutions: { name: 'UNCP' },
    agreement_types: { name: 'MARCO' },
    responsables: [{ id: 1n, name: 'Pepe', email: 'pepe@uncp.edu.pe' }],
    registered_at: new Date('2021-01-02'),
    ...overrides,
  };
}

describe('AgreementsService · getExpirationTracking (confinamiento B6-9)', () => {
  let service: AgreementsService;
  let findMany: jest.Mock<Promise<unknown[]>, [Record<string, unknown>]>;

  beforeEach(async () => {
    findMany = jest.fn((...args: [Record<string, unknown>]) => {
      void args;
      return Promise.resolve([agreementRow()]);
    });
    const prisma = { agreements: { findMany } };
    const module = await Test.createTestingModule({
      providers: [
        AgreementsService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: {} },
      ],
    }).compile();
    service = module.get(AgreementsService);
  });

  it('incluye responsables para un rol operativo', async () => {
    const rows = (await service.getExpirationTracking('procesador')) as Array<
      Record<string, unknown>
    >;
    expect(rows[0].responsables).toEqual([
      expect.objectContaining({ name: 'Pepe' }),
    ]);
  });

  it('omite responsables para el rol viewer (B6-9)', async () => {
    const rows = (await service.getExpirationTracking('viewer')) as Array<
      Record<string, unknown>
    >;
    expect(rows[0].responsables).toBeUndefined();
    // El semáforo (lo visible para el rol) sigue presente.
    expect(rows[0].temporal_status).toBe('VIGENTE');
    expect(rows[0].resolution_number).toBe('R-001');
    // El where confina al rol a los estados visibles.
    const where = findMany.mock.calls[0][0] as {
      where: { process_status?: { in?: string[] } };
    };
    expect(where.where.process_status?.in).toEqual(
      expect.arrayContaining(['REGISTRADO', 'PUBLICADO', 'EN_SEGUIMIENTO']),
    );
  });

  it('no confina el where a un rol operativo', async () => {
    await service.getExpirationTracking('admin');
    const args = findMany.mock.calls[0][0] as {
      where: { process_status?: { in?: string[] } };
    };
    expect(args.where.process_status?.in).toEqual(
      expect.arrayContaining(['SUSCRITO', 'PUBLICADO', 'EN_SEGUIMIENTO']),
    );
  });
});

describe('AgreementsService · creación de propuesta sin código (Etapa 1 en propuestas/)', () => {
  let service: AgreementsService;
  let createdData: Record<string, unknown> | undefined;
  let putUnique: jest.Mock;
  let removeRel: jest.Mock;
  let deleteAgreement: jest.Mock;

  beforeEach(async () => {
    createdData = undefined;
    putUnique = jest.fn((dir: string, filename: string) =>
      Promise.resolve(`${dir}/${filename}`),
    );
    removeRel = jest.fn(() => Promise.resolve());
    deleteAgreement = jest.fn(() => Promise.resolve({ id: 10n }));

    const tx = {
      document_types: {
        findMany: jest.fn(() =>
          Promise.resolve([
            { id: 1n, code: 'DICTAMEN', name: 'Dictamen' },
            {
              id: 2n,
              code: 'DOCUMENTO_DE_ORIGEN',
              name: 'Documento de Origen',
            },
          ]),
        ),
      },
      documents: {
        createMany: jest.fn(() => Promise.resolve({ count: 1 })),
      },
      process_events: {
        create: jest.fn(() => Promise.resolve({ id: 1n })),
      },
    };

    const prisma = {
      agreements: {
        findFirst: jest.fn(() => Promise.resolve(null)),
        create: jest.fn((args: { data: Record<string, unknown> }) => {
          createdData = args.data;
          return Promise.resolve({
            id: 10n,
            created_at: new Date('2026-06-15T10:00:00Z'),
            ...args.data,
          });
        }),
        delete: deleteAgreement,
      },
      $transaction: jest.fn(
        (fn: (t: typeof tx) => Promise<unknown>): Promise<unknown> => fn(tx),
      ),
    };

    const module = await Test.createTestingModule({
      providers: [
        AgreementsService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StorageService,
          useValue: { putUnique, removeRel },
        },
      ],
    }).compile();

    service = module.get(AgreementsService);
  });

  it('crea la propuesta con tramite_code = null y guarda el dictamen en propuestas/{año}/propuesta-{id}/', async () => {
    const fakePdf = {
      originalname: 'dictamen.pdf',
      buffer: Buffer.from('%PDF-1.4 test'),
    };

    await service.create(
      {
        title: 'Propuesta nueva',
        institution_id: 1,
        agreement_type_id: 1,
      },
      { dictamen: [fakePdf] },
    );

    expect(createdData?.tramite_code).toBeNull();
    expect(putUnique).toHaveBeenCalledWith(
      'propuestas/2026/propuesta-10',
      'dictamen.pdf',
      fakePdf.buffer,
    );
  });

  it('revierte la propuesta creada si falla la subida a S3', async () => {
    putUnique.mockRejectedValueOnce(new Error('S3 offline'));

    await expect(
      service.create(
        {
          title: 'Propuesta con fallo S3',
          institution_id: 1,
          agreement_type_id: 1,
        },
        {
          dictamen: [
            {
              originalname: 'dictamen.pdf',
              buffer: Buffer.from('%PDF-1.4 test'),
            },
          ],
        },
      ),
    ).rejects.toThrow('S3 offline');

    expect(deleteAgreement).toHaveBeenCalledWith({ where: { id: 10n } });
  });
});

describe('AgreementsService · findAll usa select explícito (M3)', () => {
  let service: AgreementsService;
  let findMany: jest.Mock<Promise<unknown[]>, [Record<string, unknown>]>;

  beforeEach(async () => {
    findMany = jest.fn((...args: [Record<string, unknown>]) => {
      void args;
      return Promise.resolve([
        agreementRow({ _count: { documents: 2, opinion_requests: 1 } }),
      ]);
    });
    const prisma = {
      agreements: {
        findMany,
        count: jest.fn(() => Promise.resolve(1)),
      },
    };
    const module = await Test.createTestingModule({
      providers: [
        AgreementsService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: {} },
      ],
    }).compile();
    service = module.get(AgreementsService);
  });

  it('omite observations (TEXT) en listados de operación', async () => {
    await service.findAll({ page: 1, per_page: 10 }, 'admin');
    const args = findMany.mock.calls[0][0];
    expect(args.include).toBeUndefined();
    const sel = args.select as Record<string, unknown>;
    expect(sel.observations).toBeUndefined();
    expect(sel.applicant_name).toBe(true);
    expect(sel._count).toEqual({
      select: { opinion_requests: true, documents: true },
    });
  });

  it('para viewer no consulta campos internos ni _count.opinion_requests', async () => {
    await service.findAll({ page: 1, per_page: 10 }, 'viewer');
    const args = findMany.mock.calls[0][0];
    const sel = args.select as Record<string, unknown>;
    expect(sel.observations).toBeUndefined();
    expect(sel.applicant_name).toBeUndefined();
    expect(sel.applicant_email).toBeUndefined();
    expect(sel.applicant_unit).toBeUndefined();
    expect(sel.rectorate_oficio_number).toBeUndefined();
    expect(sel._count).toEqual({ select: { documents: true } });
  });
});
