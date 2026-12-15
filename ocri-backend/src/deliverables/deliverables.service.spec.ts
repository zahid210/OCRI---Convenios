import { Test } from '@nestjs/testing';
import { DeliverablesService } from './deliverables.service';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../common/storage/storage.service';
import { PdfMergerService } from '../common/pdf-merger.service';

/** Convenio mínimo para poblar la plantilla de solicitud. */
function agreementRow(processStatus = 'ETAPA_3') {
  return {
    id: 1n,
    process_status: processStatus,
    tramite_code: '013-2025',
    title: 'Convenio de prueba',
    created_at: new Date('2025-03-01T00:00:00Z'),
    institutions: { name: 'UNCP' },
    responsables: [],
  };
}

function deliverableRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 10n,
    agreement_id: 1n,
    type: 'PLAN_DE_TRABAJO',
    title: 'Plan de Trabajo',
    status: 'SOLICITADO',
    period: null,
    version: 1,
    agreements: agreementRow(),
    ...overrides,
  };
}

/** `$transaction` que ejecuta el callback con el mismo mock como `tx`. */
function txRunner(prisma: Record<string, unknown>) {
  return (cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma));
}

describe('DeliverablesService', () => {
  let service: DeliverablesService;

  beforeEach(async () => {
    const prisma = { $transaction: jest.fn() };
    const module = await Test.createTestingModule({
      providers: [
        DeliverablesService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: {} },
        {
          provide: PdfMergerService,
          useValue: {
            getOficioOpinionAssets: jest.fn(() => ({
              logoIzq: '',
              logoDer: '',
            })),
            getOficioSignatureStamp: jest.fn(() => ''),
            getOficioOpinionTemplateCss: jest.fn(() => ''),
            renderOficioOpinionPdf: jest.fn(() => '2025/013-2025/x.pdf'),
          },
        },
      ],
    }).compile();
    service = module.get(DeliverablesService);
  });

  // ─── B7-1 · Confinamiento de la plantilla por rol ──────────────────────────

  describe('getRequestDocumentTemplate · confinamiento por rol (B7-1)', () => {
    const mockTemplateLookup = (agreementProcessStatus: string) => {
      const prisma = (service as unknown as { prisma: Record<string, unknown> })
        .prisma;
      prisma.agreements = {
        findUnique: jest.fn(() =>
          Promise.resolve({ process_status: 'EN_SEGUIMIENTO' }),
        ),
      };
      prisma.deliverables = {
        findUnique: jest.fn(() =>
          Promise.resolve(
            deliverableRow({
              agreements: agreementRow(agreementProcessStatus),
            }),
          ),
        ),
      };
    };

    it('responde 404 al rol viewer sobre un convenio en trámite', async () => {
      mockTemplateLookup('ETAPA_3');

      await expect(
        service.getRequestDocumentTemplate(10, 'viewer'),
      ).rejects.toThrow('Entregable no encontrado');
    });

    it('permite al rol viewer la plantilla de un convenio formalizado', async () => {
      mockTemplateLookup('PUBLICADO');

      const result = await service.getRequestDocumentTemplate(10, 'viewer');
      expect(result.oficio_number).toContain('PLAN');
    });

    it('permite a un rol operativo la plantilla de un convenio en trámite', async () => {
      mockTemplateLookup('ETAPA_3');

      const result = await service.getRequestDocumentTemplate(10, 'procesador');
      expect(result.oficio_number).toContain('PLAN');
    });
  });

  // ─── B7-6 · Año del N° de oficio derivado del convenio ─────────────────────

  describe('N° de oficio · año derivado del convenio (B7-6)', () => {
    it('usa el año del tramite_code aunque el reloj del servidor sea otro', async () => {
      const prisma = (service as unknown as { prisma: Record<string, unknown> })
        .prisma;
      prisma.agreements = {
        findUnique: jest.fn(() =>
          Promise.resolve({ process_status: 'EN_SEGUIMIENTO' }),
        ),
      };
      prisma.deliverables = {
        findUnique: jest.fn(() =>
          Promise.resolve(
            deliverableRow({
              agreements: {
                ...agreementRow('PUBLICADO'),
                tramite_code: '013-2021',
              },
            }),
          ),
        ),
      };

      const result = await service.getRequestDocumentTemplate(10, 'admin');
      // El oficio se numera con el año del convenio (2021), no con el actual.
      expect(result.oficio_number).toContain('2021');
    });
  });

  // ─── B7-2 · Tope de observaciones ──────────────────────────────────────────

  describe('evaluateDeliverable · tope de observaciones (B7-2)', () => {
    it('rechaza observar cuando ya se alcanzó el máximo', async () => {
      const prisma = (service as unknown as { prisma: Record<string, unknown> })
        .prisma;
      prisma.agreements = {
        findUnique: jest.fn(() =>
          Promise.resolve({ process_status: 'EN_SEGUIMIENTO' }),
        ),
      };
      prisma.deliverables = {
        findUnique: jest.fn(() =>
          Promise.resolve(deliverableRow({ status: 'RECIBIDO' })),
        ),
        findUniqueOrThrow: jest.fn(),
      };
      prisma.agreements = {
        findUnique: jest.fn(() =>
          Promise.resolve({ process_status: 'EN_SEGUIMIENTO' }),
        ),
      };
      const deliverableObservations = {
        count: jest.fn(() => Promise.resolve(3)),
        create: jest.fn(),
      };
      prisma.deliverable_observations = deliverableObservations;
      const tx = {
        deliverables: prisma.deliverables,
        deliverable_observations: deliverableObservations,
        agreements: prisma.agreements,
        process_events: { create: jest.fn() },
      };
      prisma.$transaction = jest.fn(txRunner(tx));

      await expect(
        service.evaluateDeliverable(10, 'OBSERVED', 'corregir algo', 1),
      ).rejects.toThrow('máximo de 3 observaciones');

      expect(deliverableObservations.create).not.toHaveBeenCalled();
    });

    it('permite observar por debajo del máximo', async () => {
      const prisma = (service as unknown as { prisma: Record<string, unknown> })
        .prisma;
      prisma.agreements = {
        findUnique: jest.fn(() =>
          Promise.resolve({ process_status: 'EN_SEGUIMIENTO' }),
        ),
      };
      prisma.deliverables = {
        findUnique: jest.fn(() =>
          Promise.resolve(deliverableRow({ status: 'RECIBIDO' })),
        ),
        findUniqueOrThrow: jest.fn(() =>
          Promise.resolve(deliverableRow({ status: 'OBSERVADO' })),
        ),
        updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
        update: jest.fn(() => Promise.resolve({})),
      };
      prisma.agreements = {
        findUnique: jest.fn(() =>
          Promise.resolve({ process_status: 'EN_SEGUIMIENTO' }),
        ),
      };
      const deliverableObservations = {
        count: jest.fn(() => Promise.resolve(1)),
        create: jest.fn(() => Promise.resolve({})),
      };
      prisma.deliverable_observations = deliverableObservations;
      const tx = {
        deliverables: prisma.deliverables,
        deliverable_observations: deliverableObservations,
        agreements: prisma.agreements,
        process_events: { create: jest.fn() },
      };
      prisma.$transaction = jest.fn(txRunner(tx));

      await service.evaluateDeliverable(10, 'OBSERVED', 'corregir algo', 1);

      expect(deliverableObservations.create).toHaveBeenCalledTimes(1);
    });
  });

  // ─── B7-7 · Re-solicitud de un Plan ya registrado ──────────────────────────

  describe('requestWorkPlan · Plan ya registrado (B7-7)', () => {
    it('rechaza volver a solicitar un Plan ya REGISTRADO', async () => {
      const prisma = (service as unknown as { prisma: Record<string, unknown> })
        .prisma;
      prisma.agreements = {
        findUnique: jest.fn(() =>
          Promise.resolve({ id: 1n, process_status: 'EN_SEGUIMIENTO' }),
        ),
      };
      const tx = {
        deliverables: {
          findFirst: jest.fn(() =>
            Promise.resolve({ id: 10n, status: 'REGISTRADO' }),
          ),
          create: jest.fn(),
        },
        agreements: {
          findUnique: jest.fn(() =>
            Promise.resolve({ id: 1n, process_status: 'EN_SEGUIMIENTO' }),
          ),
          update: jest.fn(),
        },
        process_events: { create: jest.fn() },
      };
      prisma.$transaction = jest.fn(txRunner(tx));

      await expect(service.requestWorkPlan(1, 1)).rejects.toThrow(
        'ya fue registrado',
      );
      expect(tx.deliverables.create).not.toHaveBeenCalled();
    });
  });

  // ─── H1 · Auto-conclusión al aprobar último entregable ─────────────────────

  describe('evaluateDeliverable · auto-conclusión de seguimiento (H1)', () => {
    it('concluye el seguimiento automáticamente cuando todos los entregables (incluido INFORME_FINAL) quedan REGISTRADOS', async () => {
      const prisma = (service as unknown as { prisma: Record<string, unknown> })
        .prisma;
      const agreementUpdates: unknown[] = [];
      prisma.agreements = {
        findUnique: jest.fn(() =>
          Promise.resolve({ process_status: 'EN_SEGUIMIENTO' }),
        ),
      };
      prisma.deliverables = {
        findUnique: jest.fn(() =>
          Promise.resolve(
            deliverableRow({
              id: 20n,
              type: 'INFORME_FINAL',
              title: 'Informe Final',
              status: 'RECIBIDO',
            }),
          ),
        ),
        findUniqueOrThrow: jest.fn(() =>
          Promise.resolve(
            deliverableRow({
              id: 20n,
              type: 'INFORME_FINAL',
              status: 'REGISTRADO',
              observations: [],
            }),
          ),
        ),
        updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
        update: jest.fn(() => Promise.resolve({})),
        findMany: jest.fn(() =>
          Promise.resolve([
            { id: 10n, type: 'PLAN_DE_TRABAJO', status: 'REGISTRADO' },
            { id: 20n, type: 'INFORME_FINAL', status: 'REGISTRADO' },
          ]),
        ),
      };
      prisma.agreements = {
        findUnique: jest.fn(() =>
          Promise.resolve({ process_status: 'EN_SEGUIMIENTO' }),
        ),
        update: jest.fn((args: unknown) => {
          agreementUpdates.push(args);
          return Promise.resolve({});
        }),
      };
      prisma.documents = {
        findFirst: jest.fn(() => Promise.resolve({ id: 99n })),
      };
      const tx = {
        deliverables: prisma.deliverables,
        agreements: prisma.agreements,
        process_events: { create: jest.fn() },
      };
      prisma.$transaction = jest.fn(txRunner(tx));

      const res = await service.evaluateDeliverable(
        20,
        'APPROVED',
        undefined,
        1,
      );

      expect(res.monitoring_concluded).toBe(true);
      expect(agreementUpdates).toHaveLength(1);
      const updateArg = agreementUpdates[0] as {
        data?: { process_status?: string };
      };
      expect(updateArg.data?.process_status).toBe('SEGUIMIENTO_CONCLUIDO');
    });
  });

  // ─── H2 · Bloqueo de informes mientras el Plan de Trabajo no esté REGISTRADO ─

  describe('prerrequisito de Plan de Trabajo REGISTRADO para informes (H2)', () => {
    it('impide aceptar la solicitud de un informe si el Plan de Trabajo no está REGISTRADO', async () => {
      const prisma = (service as unknown as { prisma: Record<string, unknown> })
        .prisma;
      prisma.agreements = {
        findUnique: jest.fn(() =>
          Promise.resolve({ process_status: 'EN_SEGUIMIENTO' }),
        ),
      };
      prisma.deliverables = {
        findUnique: jest.fn(() =>
          Promise.resolve(
            deliverableRow({
              id: 15n,
              type: 'INFORME_SEMESTRAL',
              title: 'Informe Semestral',
              status: 'SOLICITADO',
            }),
          ),
        ),
        findFirst: jest.fn(() => Promise.resolve({ status: 'SOLICITADO' })),
        findMany: jest.fn(() => Promise.resolve([{ status: 'SOLICITADO' }])),
      };

      await expect(service.acceptRequest(15, 1)).rejects.toThrow(
        'Plan de Trabajo ha sido aprobado y registrado',
      );
    });
  });

  // ─── A6 · Concurrencia con FOR UPDATE (Promise.all sin duplicados) ─────────

  describe('concurrencia con bloqueo FOR UPDATE en acuerdos padre (A6)', () => {
    const createSerializedLock = () => {
      let chain = Promise.resolve();
      const lock = jest.fn(async () => {
        const prev = chain;
        let release!: () => void;
        chain = new Promise<void>((res) => {
          release = res;
        });
        await prev;
        return { release };
      });
      return lock;
    };

    it('dos requestWorkPlan simultáneos (Promise.all) crean un único PLAN_DE_TRABAJO', async () => {
      const prisma = (service as unknown as { prisma: Record<string, unknown> })
        .prisma;
      let agreementStatus = 'PUBLICADO';
      const rows: Array<{
        id: bigint;
        agreement_id: bigint;
        type: string;
        status: string;
        title: string;
      }> = [];
      let nextId = 100n;
      const acquire = createSerializedLock();
      const queryRawCalls = jest.fn();

      const makeTx = () => ({
        $queryRaw: (...args: unknown[]) => {
          queryRawCalls(...args);
          return Promise.resolve([{ id: 1n }]);
        },
        agreements: {
          findUnique: jest.fn(() =>
            Promise.resolve({ id: 1n, process_status: agreementStatus }),
          ),
          updateMany: jest.fn(
            (args: {
              where: { process_status?: string };
              data: { process_status: string };
            }) => {
              if (
                args.where.process_status &&
                agreementStatus !== args.where.process_status
              ) {
                return Promise.resolve({ count: 0 });
              }
              agreementStatus = args.data.process_status;
              return Promise.resolve({ count: 1 });
            },
          ),
        },
        deliverables: {
          findFirst: jest.fn(async (args: { where: { type?: string } }) => {
            await new Promise((r) => setTimeout(r, 10));
            return (
              rows.find(
                (d) => !args.where.type || d.type === args.where.type,
              ) ?? null
            );
          }),
          create: jest.fn(
            (args: {
              data: {
                agreement_id: bigint;
                type: string;
                title: string;
                status: string;
              };
            }) => {
              const created = { id: nextId++, ...args.data };
              rows.push(created);
              return Promise.resolve(created);
            },
          ),
        },
        process_events: { create: jest.fn(() => Promise.resolve({})) },
      });

      prisma.agreements = {
        findUnique: jest.fn(() =>
          Promise.resolve({ id: 1n, process_status: agreementStatus }),
        ),
      };
      prisma.$transaction = jest.fn(
        async (cb: (tx: unknown) => Promise<unknown>) => {
          const { release } = await acquire();
          try {
            return await cb(makeTx());
          } finally {
            release();
          }
        },
      );

      const [r1, r2] = await Promise.all([
        service.requestWorkPlan(1, 1),
        service.requestWorkPlan(1, 1),
      ]);

      expect(queryRawCalls).toHaveBeenCalledTimes(2);
      expect(rows).toHaveLength(1);
      expect(r1.id).toBe(r2.id);
      expect(agreementStatus).toBe('EN_SEGUIMIENTO');
    });

    it('dos requestReport(INFORME_FINAL) simultáneos (Promise.all) no duplican el Informe Final', async () => {
      const prisma = (service as unknown as { prisma: Record<string, unknown> })
        .prisma;
      const rows: Array<{
        id: bigint;
        agreement_id: bigint;
        type: string;
        status: string;
        title: string;
        period: string | null;
      }> = [
        {
          id: 1n,
          agreement_id: 1n,
          type: 'PLAN_DE_TRABAJO',
          status: 'REGISTRADO',
          title: 'Plan de Trabajo',
          period: null,
        },
      ];
      let nextId = 200n;
      const acquire = createSerializedLock();
      const queryRawCalls = jest.fn();

      const makeTx = () => ({
        $queryRaw: (...args: unknown[]) => {
          queryRawCalls(...args);
          return Promise.resolve([{ id: 1n }]);
        },
        deliverables: {
          findMany: jest.fn(() =>
            Promise.resolve(rows.filter((r) => r.type === 'PLAN_DE_TRABAJO')),
          ),
          findFirst: jest.fn(async (args: { where: { type?: string } }) => {
            await new Promise((r) => setTimeout(r, 10));
            return rows.find((r) => r.type === args.where.type) ?? null;
          }),
          create: jest.fn(
            (args: {
              data: {
                agreement_id: bigint;
                type: string;
                title: string;
                status: string;
                period: string | null;
              };
            }) => {
              const created = { id: nextId++, ...args.data };
              rows.push(created);
              return Promise.resolve(created);
            },
          ),
        },
        process_events: { create: jest.fn(() => Promise.resolve({})) },
      });

      prisma.agreements = {
        findUnique: jest.fn(() =>
          Promise.resolve({ id: 1n, process_status: 'EN_SEGUIMIENTO' }),
        ),
      };
      prisma.$transaction = jest.fn(
        async (cb: (tx: unknown) => Promise<unknown>) => {
          const { release } = await acquire();
          try {
            return await cb(makeTx());
          } finally {
            release();
          }
        },
      );

      const [r1, r2] = await Promise.all([
        service.requestReport(1, 'INFORME_FINAL', undefined, 1),
        service.requestReport(1, 'INFORME_FINAL', undefined, 1),
      ]);

      expect(queryRawCalls).toHaveBeenCalledTimes(2);
      const finals = rows.filter((r) => r.type === 'INFORME_FINAL');
      expect(finals).toHaveLength(1);
      expect(r1.id).toBe(r2.id);
    });
  });
});
