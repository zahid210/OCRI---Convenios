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

describe('AgreementsService · creación atómica de propuesta sin código (Etapa 1 en propuestas/)', () => {
  let service: AgreementsService;
  let createdData: Record<string, unknown> | undefined;
  let putUnique: jest.Mock;
  let removeRel: jest.Mock;
  let txAgreementCreate: jest.Mock;
  let txDocTypesFindMany: jest.Mock;
  let txDocsCreateMany: jest.Mock;
  let txEventsCreate: jest.Mock;
  let transactionMock: jest.Mock;

  beforeEach(async () => {
    createdData = undefined;
    putUnique = jest.fn((dir: string, filename: string) =>
      Promise.resolve(`${dir}/${filename}`),
    );
    removeRel = jest.fn(() => Promise.resolve());
    txAgreementCreate = jest.fn((args: { data: Record<string, unknown> }) => {
      createdData = args.data;
      return Promise.resolve({
        id: 10n,
        created_at: new Date('2026-06-15T10:00:00Z'),
        ...args.data,
      });
    });
    txDocTypesFindMany = jest.fn(() =>
      Promise.resolve([
        { id: 1n, code: 'DICTAMEN', name: 'Dictamen' },
        {
          id: 2n,
          code: 'DOCUMENTO_DE_ORIGEN',
          name: 'Documento de Origen',
        },
      ]),
    );
    txDocsCreateMany = jest.fn(() => Promise.resolve({ count: 1 }));
    txEventsCreate = jest.fn(() => Promise.resolve({ id: 1n }));

    const tx = {
      agreements: { create: txAgreementCreate },
      document_types: { findMany: txDocTypesFindMany },
      documents: { createMany: txDocsCreateMany },
      process_events: { create: txEventsCreate },
    };

    transactionMock = jest.fn(
      (fn: (t: typeof tx) => Promise<unknown>): Promise<unknown> => fn(tx),
    );

    const prisma = {
      agreements: {
        findFirst: jest.fn(() => Promise.resolve(null)),
      },
      $transaction: transactionMock,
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

  it('sube a prefijo temporal en S3 y crea agreement + documents + process_events en UNA sola transacción', async () => {
    const fakePdf = {
      originalname: 'dictamen.pdf',
      buffer: Buffer.from('%PDF-1.4 test'),
    };
    const orig1 = {
      originalname: 'oficio-1.pdf',
      buffer: Buffer.from('%PDF-1.4 o1'),
    };
    const orig2 = {
      originalname: 'oficio-2.pdf',
      buffer: Buffer.from('%PDF-1.4 o2'),
    };

    await service.create(
      {
        title: 'Propuesta nueva',
        institution_id: 1,
        agreement_type_id: 1,
      },
      { dictamen: [fakePdf], documentos_origen: [orig1, orig2] },
    );

    expect(createdData?.tramite_code).toBeNull();
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(txAgreementCreate).toHaveBeenCalledTimes(1);
    expect(txDocTypesFindMany).toHaveBeenCalledTimes(1);
    expect(txDocsCreateMany).toHaveBeenCalledTimes(1);
    expect(txEventsCreate).toHaveBeenCalledTimes(1);
    const firstDir = (putUnique.mock.calls[0] as [string])[0];
    expect(firstDir).toMatch(/^tmp\/\d{4}\/[0-9a-f-]+$/);
    expect(putUnique).toHaveBeenCalledWith(
      firstDir,
      'dictamen.pdf',
      fakePdf.buffer,
    );
  });

  it('si falla la subida a S3, nunca abre transacción ni deja propuesta ni archivos huérfanos', async () => {
    putUnique
      .mockResolvedValueOnce('propuestas/2026/tmp-abc/dictamen.pdf')
      .mockRejectedValueOnce(new Error('S3 offline'));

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
          documentos_origen: [
            {
              originalname: 'anexo.pdf',
              buffer: Buffer.from('%PDF-1.4 anexo'),
            },
          ],
        },
      ),
    ).rejects.toThrow('S3 offline');

    expect(transactionMock).not.toHaveBeenCalled();
    expect(removeRel).toHaveBeenCalledWith(
      'propuestas/2026/tmp-abc/dictamen.pdf',
    );
  });

  it('si falla la transacción de BD, purga los archivos subidos al prefijo temporal', async () => {
    putUnique.mockResolvedValueOnce('propuestas/2026/tmp-xyz/dictamen.pdf');
    txDocsCreateMany.mockRejectedValueOnce(new Error('DB deadlock'));

    await expect(
      service.create(
        {
          title: 'Propuesta con fallo TX',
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
    ).rejects.toThrow('DB deadlock');

    expect(removeRel).toHaveBeenCalledWith(
      'propuestas/2026/tmp-xyz/dictamen.pdf',
    );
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

describe('AgreementsService · remove limpia tmp-{uuid}, propuesta-{id} y usa DeleteObjects en lote', () => {
  it('purga archivos con removeManyRel y elimina prefijos tmp/{año}/{uuid}, legacy tmp-{uuid} y propuesta-{id}', async () => {
    const removeManyRel = jest.fn(() =>
      Promise.resolve({ deleted: ['a', 'b', 'c'], failed: [] }),
    );
    const removePrefix = jest.fn(() => Promise.resolve());
    const prisma = {
      agreements: {
        findUnique: jest.fn(() =>
          Promise.resolve({
            id: 42n,
            tramite_code: null,
            title: 'Propuesta test',
            created_at: new Date('2026-05-10T12:00:00Z'),
            documents: [
              { file_path: 'tmp/2026/aa11bb22-cc33-4dd4/dictamen.pdf' },
              { file_path: 'propuestas/2026/tmp-abc123/anexo.pdf' },
              { file_path: 'propuestas/2026/propuesta-42/oficio.pdf' },
            ],
          }),
        ),
        delete: jest.fn(() => Promise.resolve({})),
      },
    };
    const module = await Test.createTestingModule({
      providers: [
        AgreementsService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: { removeManyRel, removePrefix } },
      ],
    }).compile();
    const service = module.get(AgreementsService);

    await service.remove(42);

    expect(removeManyRel).toHaveBeenCalledWith([
      'tmp/2026/aa11bb22-cc33-4dd4/dictamen.pdf',
      'propuestas/2026/tmp-abc123/anexo.pdf',
      'propuestas/2026/propuesta-42/oficio.pdf',
    ]);
    expect(removePrefix).toHaveBeenCalledWith('tmp/2026/aa11bb22-cc33-4dd4');
    expect(removePrefix).toHaveBeenCalledWith('propuestas/2026/tmp-abc123');
    expect(removePrefix).toHaveBeenCalledWith('propuestas/2026/propuesta-42');
  });
});
