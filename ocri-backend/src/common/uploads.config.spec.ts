import { BadRequestException } from '@nestjs/common';
import type { Request } from 'express';
import type { StorageEngine } from 'multer';
import { Readable } from 'node:stream';
import {
  DOC_TYPE_EXTENSIONS,
  MAX_FILE_SIZE,
  MAX_TOTAL_UPLOAD_BYTES,
  adendaDir,
  agreementDir,
  matchTempProposalPrefix,
  normalizeAgreementCode,
  normalizeUploadName,
  opinionDir,
  proposalDir,
  safeMulterOptions,
  sanitizeUploadName,
  tempProposalDir,
} from './uploads.config';

describe('uploads.config', () => {
  describe('rutas S3', () => {
    it('construye proposalDir, agreementDir, opinionDir y adendaDir correctamente', () => {
      expect(proposalDir(42, '2026-05-10T00:00:00Z')).toBe(
        'propuestas/2026/propuesta-42',
      );
      expect(agreementDir('013-2025', null)).toBe('2025/013-2025');
      expect(agreementDir(null, '2026-06-15T12:00:00Z', 7)).toBe(
        'propuestas/2026/propuesta-7',
      );
      expect(opinionDir('013-2025', null, 'OAJ')).toBe(
        '2025/013-2025/opiniones/OAJ',
      );
      expect(adendaDir('013-2025', null, 1)).toBe(
        '2025/013-2025/adendas/adenda-01',
      );
      expect(tempProposalDir('2026-05-10T00:00:00Z', 'abc-123')).toBe(
        'tmp/2026/abc-123',
      );
      expect(matchTempProposalPrefix('tmp/2026/abc-123/dictamen.pdf')).toBe(
        'tmp/2026/abc-123',
      );
      expect(
        matchTempProposalPrefix('propuestas/2026/tmp-abc-123/dictamen.pdf'),
      ).toBe('propuestas/2026/tmp-abc-123');
      expect(matchTempProposalPrefix('2026/001-2026/dictamen.pdf')).toBeNull();
    });

    it('rechaza path traversal en códigos de convenio o dependencia', () => {
      expect(() => agreementDir('../secret', null)).toThrow(
        BadRequestException,
      );
      expect(() => agreementDir('2025/001', null)).toThrow(BadRequestException);
      expect(() => opinionDir('001-2025', null, '../etc')).toThrow(
        BadRequestException,
      );
      expect(() => opinionDir('001-2025', null, '..')).toThrow(
        BadRequestException,
      );
      expect(() => opinionDir('001-2025', null, '.')).toThrow(
        BadRequestException,
      );
      expect(proposalDir(7, '2027-01-01T02:00:00Z')).toBe(
        'propuestas/2026/propuesta-7',
      );
    });

    it('normaliza códigos sin año al formato código-año y respeta códigos con año', () => {
      expect(normalizeAgreementCode('001', 2026)).toBe('001-2026');
      expect(normalizeAgreementCode(' 001- ', 2026)).toBe('001-2026');
      expect(normalizeAgreementCode('001-2026', 2026)).toBe('001-2026');
      expect(normalizeAgreementCode('001-2025', 2026)).toBe('001-2025');
      expect(normalizeAgreementCode('R.R. N° 0124-2026-UNCP', 2026)).toBe(
        'R.R. N° 0124-2026-UNCP',
      );
      expect(normalizeAgreementCode('   ', 2026)).toBe('');
      expect(normalizeAgreementCode('---', 2026)).toBe('');
    });
  });

  describe('sanitizeUploadName & normalizeUploadName', () => {
    it('corrige mojibake latin1→utf8 sin corromper nombres ya UTF-8', () => {
      const mojibake = Buffer.from('Resolución N° 1.pdf', 'utf8').toString(
        'latin1',
      );
      expect(normalizeUploadName(mojibake)).toBe('Resolución N° 1.pdf');
      expect(normalizeUploadName('Resolución N° 1.pdf')).toBe(
        'Resolución N° 1.pdf',
      );
    });

    it('trunca stems largos a 120 caracteres preservando extensión y rechaza extensiones no permitidas', () => {
      const longName = `${'a'.repeat(180)}.pdf`;
      const sanitized = sanitizeUploadName(longName);
      expect(sanitized).toMatch(/^a{120}\.pdf$/);

      expect(() => sanitizeUploadName('payload.exe')).toThrow(
        BadRequestException,
      );
      expect(() => sanitizeUploadName('xss.svg')).toThrow(BadRequestException);
      expect(sanitizeUploadName('..\\..\\carpeta\\doc..final.pdf')).toBe(
        'doc_final.pdf',
      );
      expect(() => sanitizeUploadName('...pdf')).toThrow(BadRequestException);
    });
  });

  describe('safeMulterOptions magic bytes', () => {
    const runUpload = (filename: string, data: Buffer) =>
      new Promise<{ buffer?: Buffer; size?: number }>((resolve, reject) => {
        const storage = safeMulterOptions().storage as StorageEngine;
        const req = {} as Request;
        const stream = Readable.from([data]);
        storage._handleFile(
          req,
          { originalname: filename, stream } as Express.Multer.File,
          (err, info) => {
            if (err)
              reject(err instanceof Error ? err : new Error(String(err)));
            else resolve(info ?? {});
          },
        );
      });

    it('acepta PDF y PNG válidos y rechaza HTML renombrado a .pdf', async () => {
      await expect(
        runUpload('ok.pdf', Buffer.from('%PDF-1.7\n...')),
      ).resolves.toMatchObject({ size: 12 });

      await expect(
        runUpload(
          'ok.png',
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
        ),
      ).resolves.toMatchObject({ size: 9 });

      await expect(
        runUpload('fake.pdf', Buffer.from('<html><script>alert(1)</script>')),
      ).rejects.toThrow(BadRequestException);
    });

    it('valida OOXML (.docx) incluso si [Content_Types].xml aparece después de 4096 bytes y rechaza ZIP plano', async () => {
      const docxTail = Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        Buffer.alloc(5000, 0x41),
        Buffer.from('[Content_Types].xml', 'ascii'),
      ]);
      await expect(
        runUpload('propuesta.docx', docxTail),
      ).resolves.toMatchObject({ size: docxTail.length });

      const plainZip = Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        Buffer.from('readme.txt'),
      ]);
      await expect(runUpload('fake.docx', plainZip)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rechaza archivos vacíos (0 bytes) con mensaje claro', async () => {
      await expect(runUpload('empty.pdf', Buffer.alloc(0))).rejects.toThrow(
        'El archivo está vacío.',
      );
    });

    it('mantiene coherencia de límites 50 MB/archivo y 150 MB/petición, y falla rápido en .docx sin firma ZIP', async () => {
      expect(MAX_FILE_SIZE).toBe(50 * 1024 * 1024);
      expect(MAX_TOTAL_UPLOAD_BYTES).toBe(150 * 1024 * 1024);
      expect(safeMulterOptions().limits?.fileSize).toBe(MAX_FILE_SIZE);

      await expect(
        runUpload('fake-big.docx', Buffer.from('<html>not a zip file</html>')),
      ).rejects.toThrow(BadRequestException);
    });

    it('restringe CONVENIO_FIRMADO solo a .pdf sin alterar NOTIFICACION_RECHAZO ni SOLICITUD_*', () => {
      expect([...DOC_TYPE_EXTENSIONS.CONVENIO_FIRMADO]).toEqual(['.pdf']);
      expect(DOC_TYPE_EXTENSIONS.NOTIFICACION_RECHAZO).toBeUndefined();
      expect(DOC_TYPE_EXTENSIONS.SOLICITUD_PLAN_TRABAJO).toBeUndefined();
      expect(DOC_TYPE_EXTENSIONS.SOLICITUD_INFORME_SEMESTRAL).toBeUndefined();
      expect(DOC_TYPE_EXTENSIONS.SOLICITUD_INFORME_FINAL).toBeUndefined();
    });
  });
});
