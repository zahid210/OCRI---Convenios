import { Test } from '@nestjs/testing';
import { ProcessService } from './process.service';
import { PrismaService } from '../prisma/prisma.service';
import { AppConfigService } from '../app-config/app-config.service';
import { PdfMergerService } from '../common/pdf-merger.service';
import { StorageService } from '../common/storage/storage.service';

const requestRow = {
  id: 7n,
  agreement_id: 1n,
  status: 'ENVIADA',
  adenda_id: null,
  adendas: null,
  dependencias: { name: 'Dependencia X' },
};

describe('ProcessService · avance a OPINIONES_COMPLETAS', () => {
  let service: ProcessService;
  let statuses: Array<{ status: string; response_date: Date | null }>;
  let agreementStatus: string;
  let agreementUpdates: Array<Record<string, unknown>>;
  let opinionUpdateManyArgs: Record<string, unknown> | undefined;
  let findManyArgs: Record<string, unknown> | undefined;
  let opinionFindUnique: jest.Mock;

  beforeEach(async () => {
    statuses = [];
    agreementStatus = 'OPINIONES_EN_CURSO';
    agreementUpdates = [];
    opinionUpdateManyArgs = undefined;
    findManyArgs = undefined;

    const tx = {
      opinion_requests: {
        updateMany: jest.fn((args: Record<string, unknown>) => {
          opinionUpdateManyArgs = args;
          return Promise.resolve({ count: 1 });
        }),
        findUniqueOrThrow: jest.fn(() =>
          Promise.resolve({ id: 7n, status: 'VALIDADA' }),
        ),
        findMany: jest.fn((args: Record<string, unknown>) => {
          findManyArgs = args;
          return Promise.resolve(statuses);
        }),
      },
      agreements: {
        findUnique: jest.fn(() =>
          Promise.resolve({ process_status: agreementStatus }),
        ),
        update: jest.fn((args: Record<string, unknown>) => {
          agreementUpdates.push(args);
          return Promise.resolve({});
        }),
      },
      process_events: { create: jest.fn(() => Promise.resolve({})) },
    };

    opinionFindUnique = jest.fn(() => Promise.resolve({ ...requestRow }));
    const prisma = {
      opinion_requests: {
        findUnique: opinionFindUnique,
      },
      documents: {
        count: jest.fn(() => Promise.resolve(1)),
      },
      $transaction: jest.fn(
        (fn: (t: typeof tx) => Promise<unknown>): Promise<unknown> => fn(tx),
      ),
    };

    const module = await Test.createTestingModule({
      providers: [
        ProcessService,
        { provide: PrismaService, useValue: prisma },
        { provide: AppConfigService, useValue: {} },
        { provide: PdfMergerService, useValue: {} },
        { provide: StorageService, useValue: {} },
      ],
    }).compile();

    service = module.get(ProcessService);
  });

  it('avanza a OPINIONES_COMPLETAS cuando todas quedaron validadas', async () => {
    statuses = [
      { status: 'VALIDADA', response_date: new Date('2026-06-01') },
      { status: 'VALIDADA', response_date: new Date('2026-06-02') },
    ];

    await service.validateOpinionRequest(7, { valid: true }, 3);

    expect(agreementUpdates).toHaveLength(1);
    const updateData = agreementUpdates[0].data as { process_status?: string };
    expect(updateData.process_status).toBe('OPINIONES_COMPLETAS');
    expect(findManyArgs?.select).toEqual(
      expect.objectContaining({ status: true, response_date: true }),
    );
  });

  it('no avanza si alguna opinión fue cancelada y no validada', async () => {
    statuses = [
      { status: 'CANCELADA', response_date: null },
      { status: 'VALIDADA', response_date: new Date('2026-06-01') },
    ];

    await service.validateOpinionRequest(7, { valid: true }, 3);

    expect(agreementUpdates).toHaveLength(0);
  });

  it('no avanza si aún hay opiniones pendientes', async () => {
    statuses = [
      { status: 'CANCELADA', response_date: null },
      { status: 'ENVIADA', response_date: null },
    ];

    await service.validateOpinionRequest(7, { valid: true }, 3);

    expect(agreementUpdates).toHaveLength(0);
  });

  it('no asigna response_date al validar ni avanza si falta el oficio de respuesta', async () => {
    statuses = [
      { status: 'VALIDADA', response_date: null },
      { status: 'VALIDADA', response_date: new Date('2026-06-02') },
    ];

    await service.validateOpinionRequest(7, { valid: true }, 3);

    const updateData = opinionUpdateManyArgs?.data as Record<string, unknown>;
    expect(updateData.response_date).toBeUndefined();
    expect(agreementUpdates).toHaveLength(0);
  });

  it('es no-op si el proceso ya está en OPINIONES_COMPLETAS o posterior', async () => {
    statuses = [{ status: 'VALIDADA', response_date: new Date('2026-06-01') }];
    agreementStatus = 'EXPEDIENTE_TECNICO_LISTO';

    await service.validateOpinionRequest(7, { valid: true }, 3);

    expect(agreementUpdates).toHaveLength(0);
  });

  it('rechaza validar si está GENERADA (sin oficio) o si la adenda está cerrada', async () => {
    opinionFindUnique.mockResolvedValueOnce({
      ...requestRow,
      status: 'GENERADA',
    });
    await expect(
      service.validateOpinionRequest(7, { valid: true }, 3),
    ).rejects.toThrow('ENVIADA');

    opinionFindUnique.mockResolvedValueOnce({
      ...requestRow,
      adenda_id: 9n,
      adendas: { status: 'CANCELADA' },
    });
    await expect(
      service.validateOpinionRequest(7, { valid: true }, 3),
    ).rejects.toThrow('CANCELADA');
  });
});

describe('ProcessService · getProcessEvents conserva los 200 más recientes', () => {
  let service: ProcessService;
  let findMany: jest.Mock<Promise<unknown[]>, [Record<string, unknown>]>;

  beforeEach(async () => {
    findMany = jest.fn((...args: [Record<string, unknown>]) => {
      void args;
      return Promise.resolve([
        {
          id: 3n,
          event_type: 'CONVENIO_PUBLICADO',
          occurred_at: new Date('2026-06-03T10:00:00Z'),
        },
        {
          id: 2n,
          event_type: 'CONVENIO_REGISTRADO',
          occurred_at: new Date('2026-06-02T10:00:00Z'),
        },
        {
          id: 1n,
          event_type: 'CONVENIO_SUSCRITO',
          occurred_at: new Date('2026-06-01T10:00:00Z'),
        },
      ]);
    });

    const prisma = {
      agreements: {
        findUnique: jest.fn(() =>
          Promise.resolve({ id: 1n, process_status: 'PUBLICADO' }),
        ),
      },
      process_events: { findMany },
    };

    const module = await Test.createTestingModule({
      providers: [
        ProcessService,
        { provide: PrismaService, useValue: prisma },
        { provide: AppConfigService, useValue: {} },
        { provide: PdfMergerService, useValue: {} },
        { provide: StorageService, useValue: {} },
      ],
    }).compile();

    service = module.get(ProcessService);
  });

  it('consulta en orden descendente con take=200 y devuelve en orden cronológico ascendente', async () => {
    const events = (await service.getProcessEvents(
      1,
      'admin',
    )) as unknown as Array<{
      id: number;
      event_type: string;
    }>;

    const args = findMany.mock.calls[0][0];
    expect(args.orderBy).toEqual([{ occurred_at: 'desc' }, { id: 'desc' }]);
    expect(args.take).toBe(200);
    expect(events.map((e) => e.id)).toEqual([1, 2, 3]);
  });
});

describe('ProcessService · concurrencia FOR UPDATE y guardas de estado (A6)', () => {
  const createSerializedLock = () => {
    let chain = Promise.resolve();
    return async () => {
      const prev = chain;
      let release!: () => void;
      chain = new Promise<void>((res) => {
        release = res;
      });
      await prev;
      return { release };
    };
  };

  it('dos generateOficioOpinion simultáneos (Promise.all) dejan un solo documento sin duplicados', async () => {
    const acquire = createSerializedLock();
    const queryRawCalls = jest.fn();
    const removeRel = jest.fn(() => Promise.resolve());
    let seq = 0;
    const renderOficioOpinionPdf = jest.fn(() => {
      seq += 1;
      return Promise.resolve(
        `propuestas/2026/propuesta-1/opiniones/OAJ/oficio-${seq}.pdf`,
      );
    });

    const docs: Array<{ id: bigint; file_path: string }> = [];
    let nextDocId = 10n;
    const reqState = {
      id: 7n,
      agreement_id: 1n,
      stage: 'ETAPA_1_PROPUESTA',
      status: 'GENERADA',
      adenda_id: null,
      adendas: null,
      oficio_number: '001-2026',
      directed_to: 'OAJ',
      sent_via: null,
      adesa_number: null,
      sent_at: null,
      observations: null,
      dependencias: { code: 'OAJ', name: 'Oficina de Asesoría Jurídica' },
      agreements: {
        id: 1n,
        tramite_code: null,
        created_at: new Date('2026-05-01T12:00:00Z'),
        process_status: 'OPINIONES_EN_CURSO',
      },
    };

    const makeTx = () => ({
      $queryRaw: (...args: unknown[]) => {
        queryRawCalls(...args);
        return Promise.resolve([{ id: 1n }]);
      },
      documents: {
        findMany: jest.fn(() => Promise.resolve([...docs])),
        deleteMany: jest.fn((args: { where: { id: { in: bigint[] } } }) => {
          const toDelete = new Set(args.where.id.in);
          for (let i = docs.length - 1; i >= 0; i--) {
            if (toDelete.has(docs[i].id)) docs.splice(i, 1);
          }
          return Promise.resolve({ count: toDelete.size });
        }),
        create: jest.fn((args: { data: { file_path: string } }) => {
          const created = { id: nextDocId++, file_path: args.data.file_path };
          docs.push(created);
          return Promise.resolve(created);
        }),
      },
      opinion_requests: {
        updateMany: jest.fn((args: { data: { status: string } }) => {
          if (reqState.status === 'CANCELADA')
            return Promise.resolve({ count: 0 });
          reqState.status = args.data.status;
          return Promise.resolve({ count: 1 });
        }),
        findUniqueOrThrow: jest.fn(() => Promise.resolve({ ...reqState })),
      },
      process_events: { create: jest.fn(() => Promise.resolve({})) },
    });

    const prisma = {
      opinion_requests: {
        findUnique: jest.fn(() => Promise.resolve({ ...reqState })),
      },
      documents: {
        findMany: jest.fn(() => Promise.resolve([...docs])),
      },
      document_types: {
        findUnique: jest.fn(() => Promise.resolve({ id: 3n })),
      },
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
        const { release } = await acquire();
        try {
          return await cb(makeTx());
        } finally {
          release();
        }
      }),
    };

    const module = await Test.createTestingModule({
      providers: [
        ProcessService,
        { provide: PrismaService, useValue: prisma },
        { provide: AppConfigService, useValue: {} },
        { provide: PdfMergerService, useValue: { renderOficioOpinionPdf } },
        { provide: StorageService, useValue: { removeRel } },
      ],
    }).compile();

    const service = module.get(ProcessService);

    await Promise.all([
      service.generateOficioOpinion(
        7,
        { bodyHtml: '<p>Oficio 1</p>', oficio_number: '001-2026' },
        1,
      ),
      service.generateOficioOpinion(
        7,
        { bodyHtml: '<p>Oficio 2</p>', oficio_number: '002-2026' },
        1,
      ),
    ]);

    expect(queryRawCalls).toHaveBeenCalledTimes(2);
    expect(docs).toHaveLength(1);
    expect(removeRel).toHaveBeenCalledWith(
      'propuestas/2026/propuesta-1/opiniones/OAJ/oficio-1.pdf',
    );
  });

  it('dos deleteOpinionRequest simultáneos (Promise.all) solo permiten borrar una vez y rechazan la carrera', async () => {
    const acquire = createSerializedLock();
    const queryRawCalls = jest.fn();
    let exists = true;

    const makeTx = () => ({
      $queryRaw: (...args: unknown[]) => {
        queryRawCalls(...args);
        return Promise.resolve([{ id: 1n }]);
      },
      documents: {
        findMany: jest.fn(() => Promise.resolve([])),
      },
      opinion_requests: {
        deleteMany: jest.fn(() => {
          if (!exists) return Promise.resolve({ count: 0 });
          exists = false;
          return Promise.resolve({ count: 1 });
        }),
        findMany: jest.fn(() => Promise.resolve([])),
      },
      agreements: {
        findUnique: jest.fn(() =>
          Promise.resolve({ process_status: 'OPINIONES_EN_CURSO' }),
        ),
        update: jest.fn(() => Promise.resolve({})),
      },
      process_events: { create: jest.fn(() => Promise.resolve({})) },
    });

    const prisma = {
      opinion_requests: {
        findUnique: jest.fn(() =>
          Promise.resolve({
            id: 7n,
            agreement_id: 1n,
            stage: 'ETAPA_1_PROPUESTA',
            status: 'GENERADA',
            adenda_id: null,
            adendas: null,
            documents: [],
          }),
        ),
      },
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
        const { release } = await acquire();
        try {
          return await cb(makeTx());
        } finally {
          release();
        }
      }),
    };

    const module = await Test.createTestingModule({
      providers: [
        ProcessService,
        { provide: PrismaService, useValue: prisma },
        { provide: AppConfigService, useValue: {} },
        { provide: PdfMergerService, useValue: {} },
        { provide: StorageService, useValue: { removeRel: jest.fn() } },
      ],
    }).compile();

    const service = module.get(ProcessService);

    const results = await Promise.allSettled([
      service.deleteOpinionRequest(7, 1),
      service.deleteOpinionRequest(7, 1),
    ]);

    expect(queryRawCalls).toHaveBeenCalledTimes(2);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });
});
