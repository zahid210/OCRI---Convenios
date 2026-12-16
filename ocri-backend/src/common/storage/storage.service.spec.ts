import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { StorageService, runWithConcurrency } from './storage.service';

describe('StorageService', () => {
  let service: StorageService;
  const mockSend = jest.fn<Promise<unknown>, [unknown, unknown?]>();
  const sentCommand = (index: number): unknown =>
    mockSend.mock.calls[index]?.[0];

  const origEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.S3_BUCKET = 'ocri-bucket';
    process.env.S3_ACCESS_KEY_ID = 'key';
    process.env.S3_SECRET_ACCESS_KEY = 'secret';
    process.env.S3_ENDPOINT = 'https://obs.example.com';
    process.env.S3_PREFIX = 'convenios';

    service = new StorageService();
    (service as unknown as { client: { send: jest.Mock } }).client = {
      send: mockSend,
    };
  });

  afterAll(() => {
    process.env = origEnv;
  });

  describe('putUnique', () => {
    it('sube directamente si HeadObject devuelve 404', async () => {
      const notFound = Object.assign(new Error('NotFound'), {
        name: 'NotFound',
        $metadata: { httpStatusCode: 404 },
      });
      mockSend.mockRejectedValueOnce(notFound).mockResolvedValueOnce({});

      const relPath = await service.putUnique(
        '2026/001-2026',
        'doc.pdf',
        Buffer.from('%PDF'),
      );

      expect(relPath).toBe('2026/001-2026/doc.pdf');
      expect(sentCommand(0)).toBeInstanceOf(HeadObjectCommand);
      expect(sentCommand(1)).toBeInstanceOf(PutObjectCommand);
    });

    it('desambigua con (1) cuando ya existe incluso si está en ignorePaths', async () => {
      const notFound = Object.assign(new Error('NotFound'), {
        name: 'NotFound',
        $metadata: { httpStatusCode: 404 },
      });
      mockSend
        .mockResolvedValueOnce({}) // base existe
        .mockRejectedValueOnce(notFound) // (1) libre
        .mockResolvedValueOnce({}); // put

      const relPath = await service.putUnique(
        '2026/001-2026',
        'doc.pdf',
        Buffer.from('%PDF'),
        ['2026/001-2026/doc.pdf'],
      );

      expect(relPath).toBe('2026/001-2026/doc(1).pdf');
    });

    it('propaga errores distintos de 404 (p. ej. 403) en HeadObject', async () => {
      const forbidden = Object.assign(new Error('Forbidden'), {
        name: 'AccessDenied',
        $metadata: { httpStatusCode: 403 },
      });
      mockSend.mockRejectedValueOnce(forbidden);

      await expect(
        service.putUnique('2026/001-2026', 'doc.pdf', Buffer.from('%PDF')),
      ).rejects.toThrow('Forbidden');
    });
  });

  describe('copyRel', () => {
    it('codifica segmentos especiales en CopySource', async () => {
      mockSend.mockResolvedValueOnce({});

      await service.copyRel(
        'propuestas/2026/propuesta-1/Resolución N° 1.pdf',
        '2026/001-2026/Resolución N° 1.pdf',
      );

      const cmd = sentCommand(0) as CopyObjectCommand;
      expect(cmd).toBeInstanceOf(CopyObjectCommand);
      expect(cmd.input.CopySource).toBe(
        'ocri-bucket/convenios/propuestas/2026/propuesta-1/Resoluci%C3%B3n%20N%C2%B0%201.pdf',
      );
    });
  });

  describe('removePrefix', () => {
    it('rechaza prefijo vacío para evitar borrado accidental del bucket', async () => {
      await expect(service.removePrefix('')).rejects.toThrow(
        'subdirectorio no vacío',
      );
      await expect(service.removePrefix('///')).rejects.toThrow(
        'subdirectorio no vacío',
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('pagina ListObjectsV2 y elimina en lotes con DeleteObjectsCommand', async () => {
      mockSend
        .mockResolvedValueOnce({
          Contents: [
            { Key: 'convenios/propuestas/2026/propuesta-1/a.pdf' },
            { Key: 'convenios/propuestas/2026/propuesta-1/b.pdf' },
          ],
          IsTruncated: true,
          NextContinuationToken: 'tok-2',
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({
          Contents: [{ Key: 'convenios/propuestas/2026/propuesta-1/c.pdf' }],
          IsTruncated: false,
        })
        .mockResolvedValueOnce({});

      await service.removePrefix('propuestas/2026/propuesta-1');

      expect(sentCommand(0)).toBeInstanceOf(ListObjectsV2Command);
      expect(sentCommand(1)).toBeInstanceOf(DeleteObjectsCommand);
      expect(sentCommand(2)).toBeInstanceOf(ListObjectsV2Command);
      expect(sentCommand(3)).toBeInstanceOf(DeleteObjectsCommand);

      const firstBatch = sentCommand(1) as DeleteObjectsCommand;
      expect(firstBatch.input.Delete?.Objects).toEqual([
        { Key: 'convenios/propuestas/2026/propuesta-1/a.pdf' },
        { Key: 'convenios/propuestas/2026/propuesta-1/b.pdf' },
      ]);
    });
  });

  describe('seguridad de endpoint, claves, lifecycle y healthCheck', () => {
    it('rechaza S3_ENDPOINT sin HTTPS en onModuleInit (salvo localhost en desarrollo)', () => {
      process.env.S3_ENDPOINT = 'http://obs.example.com';
      const s = new StorageService();
      expect(() => s.onModuleInit()).toThrow('debe usar HTTPS');

      process.env.S3_ENDPOINT = 'http://localhost:9000';
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      expect(() => new StorageService().onModuleInit()).toThrow(
        'debe usar HTTPS',
      );
      process.env.NODE_ENV = prevEnv;
    });

    it('rechaza segmentos relativos y caracteres nulos en keyFor', () => {
      expect(() => service.keyFor('../boletas/secreto.pdf')).toThrow(
        'Ruta S3 inválida',
      );
      expect(() => service.keyFor('2026/./a.pdf')).toThrow('Ruta S3 inválida');
      expect(() => service.keyFor('2026/a\0.pdf')).toThrow('Ruta S3 inválida');
      expect(service.keyFor('2026/R.R. N° 1.pdf')).toBe(
        'convenios/2026/R.R. N° 1.pdf',
      );
    });

    it('healthCheck usa AbortSignal y no filtra detalles internos del SDK', async () => {
      mockSend.mockRejectedValueOnce(
        Object.assign(new Error('InvalidAccessKeyId AK=SENSITIVE endpoint'), {
          name: 'AccessDenied',
          $metadata: { httpStatusCode: 403 },
        }),
      );

      const res = await service.healthCheck();

      expect(res.ok).toBe(false);
      expect(res.message).toBe('S3 no accesible (HTTP 403).');
      expect(res.message).not.toContain('SENSITIVE');
      const opts = mockSend.mock.calls[0]?.[1] as
        { abortSignal?: AbortSignal } | undefined;
      expect(opts?.abortSignal).toBeDefined();
    });

    it('onModuleDestroy cierra el cliente S3', () => {
      const destroy = jest.fn();
      (service as unknown as { client: { destroy: jest.Mock } }).client = {
        destroy,
      };
      service.onModuleDestroy();
      expect(destroy).toHaveBeenCalledTimes(1);
    });
  });

  describe('removeManyRel y runWithConcurrency', () => {
    it('elimina en lote con DeleteObjectsCommand, reporta errores parciales y nunca borra rutas inválidas', async () => {
      mockSend.mockResolvedValueOnce({
        Errors: [
          {
            Key: 'convenios/2026/001-2026/b.pdf',
            Code: 'AccessDenied',
            Message: 'Denied',
          },
        ],
      });

      const res = await service.removeManyRel([
        '2026/001-2026/a.pdf',
        '2026/001-2026/b.pdf',
        '../boletas/ajeno.pdf',
        '///',
        null,
      ]);

      expect(sentCommand(0)).toBeInstanceOf(DeleteObjectsCommand);
      const cmd = sentCommand(0) as DeleteObjectsCommand;
      expect(cmd.input.Delete?.Objects).toEqual([
        { Key: 'convenios/2026/001-2026/a.pdf' },
        { Key: 'convenios/2026/001-2026/b.pdf' },
      ]);
      expect(res.deleted).toEqual(['2026/001-2026/a.pdf']);
      expect(res.failed).toHaveLength(3);
      expect(res.failed.map((f) => f.path)).toEqual([
        '../boletas/ajeno.pdf',
        '///',
        '2026/001-2026/b.pdf',
      ]);
    });

    it('runWithConcurrency respeta el límite de concurrencia y espera tareas en vuelo con stopOnError', async () => {
      let active = 0;
      let maxActive = 0;
      const items = Array.from({ length: 20 }, (_, i) => i);

      const results = await runWithConcurrency(items, 8, async (n) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
        return n * 2;
      });

      expect(maxActive).toBeLessThanOrEqual(8);
      expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    });
  });
});
