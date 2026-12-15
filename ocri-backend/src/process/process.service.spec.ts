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
