import { BadRequestException, ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ProcessService } from './process.service';
import { PrismaService } from '../prisma/prisma.service';
import { AppConfigService } from '../app-config/app-config.service';
import { PdfMergerService } from '../common/pdf-merger.service';
import { StorageService } from '../common/storage/storage.service';
import { currentLimaYear } from '../common/uploads.config';

describe('ProcessService · registerAgreement reubica carpeta de propuesta en S3', () => {
  let service: ProcessService;
  let copyRel: jest.Mock;
  let putUnique: jest.Mock;
  let removeRel: jest.Mock;
  let removeManyRel: jest.Mock;
  let removePrefix: jest.Mock;
  let executeRaw: jest.Mock;
  let txDocUpdate: jest.Mock;
  let prismaDocsFindMany: jest.Mock;
  let responsablesCreateMany: jest.Mock;
  let deliverablesCreateMany: jest.Mock;
  let docCount: jest.Mock;
  let agreementUpdate: jest.Mock;
  let txFindFirst: jest.Mock;

  const baseAgreement = {
    id: 42n,
    tramite_code: null as string | null,
    resolution_number: null as string | null,
    title: 'CONVENIO DE PRUEBA',
    process_status: 'SUSCRITO',
    validity_status: 'PENDIENTE',
    stage: 'ETAPA_2_REGISTRO',
    created_at: new Date('2026-05-10T12:00:00Z'),
  };

  const proposalDocs = [
    { id: 101n, file_path: 'propuestas/2026/propuesta-42/dictamen.pdf' },
    {
      id: 102n,
      file_path: 'propuestas/2026/propuesta-42/opiniones/OAJ/oficio.pdf',
    },
  ];

  const signedFile = {
    originalname: 'convenio-firmado.pdf',
    buffer: Buffer.from('%PDF-1.4 signed'),
  };

  beforeEach(async () => {
    copyRel = jest.fn(() => Promise.resolve());
    putUnique = jest.fn((dir: string, filename: string) =>
      Promise.resolve(`${dir}/${filename}`),
    );
    removeRel = jest.fn(() => Promise.resolve());
    removeManyRel = jest.fn((paths: string[]) =>
      Promise.resolve({ deleted: [...paths], failed: [] }),
    );
    removePrefix = jest.fn(() => Promise.resolve());
    executeRaw = jest.fn(() => Promise.resolve(2));
    txDocUpdate = jest.fn(() => Promise.resolve({}));
    prismaDocsFindMany = jest.fn(() => Promise.resolve(proposalDocs));
    responsablesCreateMany = jest.fn(() => Promise.resolve({ count: 1 }));
    deliverablesCreateMany = jest.fn(() => Promise.resolve({ count: 4 }));
    docCount = jest.fn(() => Promise.resolve(0));
    agreementUpdate = jest.fn(() => Promise.resolve(baseAgreement));
    txFindFirst = jest.fn(() => Promise.resolve(null));

    const tx = {
      agreements: {
        findFirst: txFindFirst,
        findUnique: jest.fn(() => Promise.resolve(baseAgreement)),
        update: agreementUpdate,
      },
      $executeRaw: executeRaw,
      documents: {
        create: jest.fn(() => Promise.resolve({ id: 200n })),
        update: txDocUpdate,
        count: jest.fn(() => Promise.resolve(0)),
        findMany: jest.fn(() => Promise.resolve([])),
        deleteMany: jest.fn(() => Promise.resolve({ count: 0 })),
      },
      document_types: {
        findUnique: jest.fn(() =>
          Promise.resolve({ id: 5n, name: 'Convenio Firmado Escaneado' }),
        ),
      },
      agreement_responsables: {
        deleteMany: jest.fn(() => Promise.resolve({ count: 0 })),
        createMany: responsablesCreateMany,
      },
      deliverables: {
        createMany: deliverablesCreateMany,
      },
      process_events: {
        create: jest.fn(() => Promise.resolve({ id: 1n })),
      },
    };

    const prisma = {
      agreements: {
        findUnique: jest.fn(() => Promise.resolve(baseAgreement)),
        findFirst: jest.fn(() => Promise.resolve(null)),
      },
      documents: {
        findMany: prismaDocsFindMany,
        count: docCount,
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
        {
          provide: StorageService,
          useValue: {
            copyRel,
            putUnique,
            removeRel,
            removeManyRel,
            removePrefix,
          },
        },
      ],
    }).compile();

    service = module.get(ProcessService);
  });

  it('guarda tramite_code y resolution_number, mueve archivos a {año}/{código} y elimina la carpeta de propuesta', async () => {
    const result = await service.registerAgreement(
      42,
      {
        resolution_number: '007-2026',
        start_date: '2026-06-01',
        end_date: '2027-06-01',
        responsables: [{ name: 'Juan Pérez', side: 'UNCP' }],
      },
      signedFile,
      1,
    );

    expect(result).toEqual(
      expect.objectContaining({
        tramite_code: '007-2026',
        resolution_number: '007-2026',
        process_status: 'REGISTRADO',
      }),
    );

    // 1. Copia todos los documentos previos preservando subcarpetas
    expect(copyRel).toHaveBeenCalledWith(
      'propuestas/2026/propuesta-42/dictamen.pdf',
      '2026/007-2026/dictamen.pdf',
    );
    expect(copyRel).toHaveBeenCalledWith(
      'propuestas/2026/propuesta-42/opiniones/OAJ/oficio.pdf',
      '2026/007-2026/opiniones/OAJ/oficio.pdf',
    );

    // 2. Sube el convenio firmado directo a 2026/007-2026
    expect(putUnique).toHaveBeenCalledWith(
      '2026/007-2026',
      'convenio-firmado.pdf',
      signedFile.buffer,
    );

    // 3. Reescribe file_path con un único UPDATE parametrizado y crea responsables + entregables en lote
    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect(responsablesCreateMany).toHaveBeenCalledTimes(1);
    expect(deliverablesCreateMany).toHaveBeenCalledTimes(1);
    const delCalls = deliverablesCreateMany.mock.calls as Array<
      [{ data: Array<{ type: string }> }]
    >;
    expect(delCalls[0][0].data.map((d) => d.type)).toEqual([
      'PLAN_DE_TRABAJO',
      'INFORME_SEMESTRAL',
      'INFORME_SEMESTRAL',
      'INFORME_FINAL',
    ]);
    const agreementUpdateCalls = agreementUpdate.mock.calls as Array<
      [{ data: { tramite_code?: string; resolution_number?: string } }]
    >;
    expect(agreementUpdateCalls[0][0].data.tramite_code).toBe('007-2026');
    expect(agreementUpdateCalls[0][0].data.resolution_number).toBe('007-2026');

    // 4. Verifica que la comprobación de documentos restantes filtre por agreement_id
    //    (usa índice en vez de full scan) y purga la carpeta de la propuesta
    expect(docCount).toHaveBeenCalledWith({
      where: {
        agreement_id: 42n,
        file_path: { startsWith: 'propuestas/2026/propuesta-42/' },
      },
    });
    expect(removePrefix).toHaveBeenCalledWith('propuestas/2026/propuesta-42');
  });

  it('revierte las copias en {año}/{código} y conserva propuestas/ si la transacción falla', async () => {
    txFindFirst.mockResolvedValueOnce({ id: 99n });

    await expect(
      service.registerAgreement(
        42,
        {
          resolution_number: '007-2026',
          start_date: '2026-06-01',
          end_date: '2027-06-01',
          responsables: [{ name: 'Juan Pérez', side: 'UNCP' }],
        },
        signedFile,
        1,
      ),
    ).rejects.toThrow(ConflictException);

    // Purga las copias nuevas en lote y el archivo firmado recién subido
    expect(removeRel).toHaveBeenCalledWith(
      '2026/007-2026/convenio-firmado.pdf',
    );
    expect(removeManyRel).toHaveBeenCalledWith([
      '2026/007-2026/dictamen.pdf',
      '2026/007-2026/opiniones/OAJ/oficio.pdf',
    ]);
    // Nunca borra la carpeta original de la propuesta
    expect(removePrefix).not.toHaveBeenCalled();
  });

  it('normaliza código sin año (ej. 001 -> 001-añoActual) en BD y carpeta S3', async () => {
    const year = currentLimaYear();
    const expectedCode = `001-${year}`;

    const result = await service.registerAgreement(
      42,
      {
        resolution_number: '001',
        start_date: '2026-06-01',
        end_date: '2027-06-01',
        responsables: [{ name: 'Juan Pérez', side: 'UNCP' }],
      },
      signedFile,
      1,
    );

    expect(result).toEqual(
      expect.objectContaining({
        tramite_code: expectedCode,
        resolution_number: expectedCode,
        process_status: 'REGISTRADO',
      }),
    );
    expect(copyRel).toHaveBeenCalledWith(
      'propuestas/2026/propuesta-42/dictamen.pdf',
      `${year}/${expectedCode}/dictamen.pdf`,
    );
    expect(putUnique).toHaveBeenCalledWith(
      `${year}/${expectedCode}`,
      'convenio-firmado.pdf',
      signedFile.buffer,
    );
    const agreementUpdateCalls = agreementUpdate.mock.calls as Array<
      [{ data: { tramite_code?: string; resolution_number?: string } }]
    >;
    expect(agreementUpdateCalls[0][0].data.tramite_code).toBe(expectedCode);
    expect(agreementUpdateCalls[0][0].data.resolution_number).toBe(
      expectedCode,
    );
  });

  it('resuelve colisión intra-lote y limpia tanto tmp/{año}/{uuid}/ como el prefijo legacy propuestas/{año}/tmp-{uuid}/', async () => {
    prismaDocsFindMany.mockResolvedValueOnce([
      { id: 101n, file_path: 'tmp/2026/aa11-bb22/anexo.pdf' },
      { id: 102n, file_path: 'propuestas/2026/tmp-abc123/anexo.pdf' },
      { id: 103n, file_path: 'propuestas/2026/propuesta-42/anexo.pdf' },
    ]);

    await service.registerAgreement(
      42,
      {
        resolution_number: '007-2026',
        start_date: '2026-06-01',
        end_date: '2027-06-01',
        responsables: [{ name: 'Juan Pérez', side: 'UNCP' }],
      },
      signedFile,
      1,
    );

    expect(copyRel).toHaveBeenCalledWith(
      'tmp/2026/aa11-bb22/anexo.pdf',
      '2026/007-2026/anexo.pdf',
    );
    expect(copyRel).toHaveBeenCalledWith(
      'propuestas/2026/tmp-abc123/anexo.pdf',
      '2026/007-2026/anexo(1).pdf',
    );
    expect(copyRel).toHaveBeenCalledWith(
      'propuestas/2026/propuesta-42/anexo.pdf',
      '2026/007-2026/anexo(2).pdf',
    );
    expect(txDocUpdate).toHaveBeenCalledWith({
      where: { id: 102n },
      data: expect.objectContaining({
        file_path: '2026/007-2026/anexo(1).pdf',
      }) as Record<string, unknown>,
    });
    expect(txDocUpdate).toHaveBeenCalledWith({
      where: { id: 103n },
      data: expect.objectContaining({
        file_path: '2026/007-2026/anexo(2).pdf',
      }) as Record<string, unknown>,
    });
    expect(removePrefix).toHaveBeenCalledWith('tmp/2026/aa11-bb22');
    expect(removePrefix).toHaveBeenCalledWith('propuestas/2026/tmp-abc123');
    expect(removePrefix).toHaveBeenCalledWith('propuestas/2026/propuesta-42');
  });

  it('paraleliza CopyObject hasta 8 y revierte todas las copias asentadas ante fallo parcial', async () => {
    const manyDocs = Array.from({ length: 12 }, (_, i) => ({
      id: BigInt(100 + i),
      file_path: `propuestas/2026/propuesta-42/doc-${i}.pdf`,
    }));
    prismaDocsFindMany.mockResolvedValueOnce(manyDocs);

    let active = 0;
    let maxActive = 0;
    copyRel.mockImplementation(async (oldPath: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      if (oldPath.endsWith('doc-3.pdf')) {
        throw new Error('OBS CopyObject fallo parcial');
      }
    });

    await expect(
      service.registerAgreement(
        42,
        {
          resolution_number: '007-2026',
          start_date: '2026-06-01',
          end_date: '2027-06-01',
          responsables: [{ name: 'Juan Pérez', side: 'UNCP' }],
        },
        signedFile,
        1,
      ),
    ).rejects.toThrow('OBS CopyObject fallo parcial');

    expect(maxActive).toBeLessThanOrEqual(8);
    expect(removeManyRel).toHaveBeenCalledTimes(1);
    const rolledBack = (removeManyRel.mock.calls[0] as [string[]])[0];
    expect(rolledBack.length).toBeGreaterThan(0);
    expect(rolledBack).not.toContain('2026/007-2026/doc-3.pdf');
    expect(removePrefix).not.toHaveBeenCalled();
  });

  it('rechaza archivos no PDF al registrar CONVENIO_FIRMADO en registerAgreement', async () => {
    await expect(
      service.registerAgreement(
        42,
        {
          resolution_number: '007-2026',
          start_date: '2026-06-01',
          end_date: '2027-06-01',
          responsables: [{ name: 'Juan Pérez', side: 'UNCP' }],
        },
        {
          originalname: 'convenio.docx',
          buffer: Buffer.from('PK\x03\x04'),
        },
        1,
      ),
    ).rejects.toThrow(BadRequestException);

    expect(copyRel).not.toHaveBeenCalled();
    expect(putUnique).not.toHaveBeenCalled();
  });
});
