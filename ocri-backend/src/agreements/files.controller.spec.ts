import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PassThrough } from 'node:stream';
import { FilesController } from './files.controller';
import { StorageService } from '../common/storage/storage.service';
import { PrismaService } from '../prisma/prisma.service';

describe('FilesController · seguridad de descarga (A-2, A-3, M-4)', () => {
  let controller: FilesController;
  let findUnique: jest.Mock;
  let getObjectStream: jest.Mock;

  beforeEach(async () => {
    findUnique = jest.fn();
    getObjectStream = jest.fn();

    const module = await Test.createTestingModule({
      controllers: [FilesController],
      providers: [
        { provide: StorageService, useValue: { getObjectStream } },
        { provide: PrismaService, useValue: { documents: { findUnique } } },
      ],
    }).compile();

    controller = module.get(FilesController);
  });

  function mockResponse() {
    const headers: Record<string, string> = {};
    const out = new PassThrough() as PassThrough & {
      headers: Record<string, string>;
      setHeader: (k: string, v: string) => void;
      statusCode?: number;
      status: (code: number) => { json: (body: unknown) => void };
      jsonBody?: unknown;
    };
    out.headers = headers;
    out.setHeader = (k: string, v: string) => {
      headers[k.toLowerCase()] = v;
    };
    out.status = (code: number) => {
      out.statusCode = code;
      return {
        json: (body: unknown) => {
          out.jsonBody = body;
        },
      };
    };
    return out;
  }

  it('oculta documentos de ETAPA_1_PROPUESTA al rol viewer (404)', async () => {
    findUnique.mockResolvedValueOnce({
      file_path: '2026/001-2026/dictamen.pdf',
      stage: 'ETAPA_1_PROPUESTA',
      opinion_request_id: null,
      agreements: { process_status: 'PUBLICADO' },
    });

    await expect(
      controller.serveById(
        1,
        {
          user: { id: 2, email: 'v@uncp.edu.pe', role: 'viewer' },
          query: {},
        } as never,
        mockResponse() as never,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('oculta documentos vinculados a opinion_request al rol viewer (404)', async () => {
    findUnique.mockResolvedValueOnce({
      file_path: '2026/001-2026/opiniones/OAJ/oficio.pdf',
      stage: 'ETAPA_3_SEGUIMIENTO',
      opinion_request_id: 5n,
      agreements: { process_status: 'EN_SEGUIMIENTO' },
    });

    await expect(
      controller.serveById(
        2,
        {
          user: { id: 2, email: 'v@uncp.edu.pe', role: 'viewer' },
          query: {},
        } as never,
        mockResponse() as never,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('permite al viewer descargar documentos formalizados y agrega Cache-Control: private, no-store', async () => {
    findUnique.mockResolvedValueOnce({
      file_path: '2026/001-2026/convenio.pdf',
      stage: 'ETAPA_2_REGISTRO',
      opinion_request_id: null,
      document_types: { code: 'CONVENIO_FIRMADO' },
      agreements: { process_status: 'PUBLICADO' },
    });
    const stream = new PassThrough();
    getObjectStream.mockResolvedValueOnce({
      stream,
      contentType: 'application/pdf',
      length: 4,
    });
    const res = mockResponse();

    await controller.serveById(
      3,
      {
        user: { id: 2, email: 'v@uncp.edu.pe', role: 'viewer' },
        query: {},
      } as never,
      res as never,
    );

    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['content-disposition']).toBe('inline');
  });

  it('preserva la extensión real del archivo cuando ?name= intenta cambiarla', async () => {
    findUnique.mockResolvedValueOnce({
      file_path: '2026/001-2026/convenio.pdf',
      stage: 'ETAPA_2_REGISTRO',
      opinion_request_id: null,
      document_types: { code: 'CONVENIO_FIRMADO' },
      agreements: { process_status: 'PUBLICADO' },
    });
    const stream = new PassThrough();
    getObjectStream.mockResolvedValueOnce({
      stream,
      contentType: 'application/pdf',
      length: 0,
    });
    const res = mockResponse();

    await controller.serveById(
      5,
      {
        user: { id: 1, email: 'a@uncp.edu.pe', role: 'admin' },
        query: { name: 'evil.html' },
      } as never,
      res as never,
    );

    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="evil.pdf"',
    );
    expect(res.headers['content-length']).toBe('0');
  });

  it('oculta al viewer documentos internos aunque tengan stage ETAPA_2_REGISTRO', async () => {
    findUnique.mockResolvedValueOnce({
      file_path: '2026/001-2026/informe-ocri.pdf',
      stage: 'ETAPA_2_REGISTRO',
      opinion_request_id: null,
      document_types: { code: 'INFORME_TECNICO_OCRI' },
      agreements: { process_status: 'REGISTRADO' },
    });

    await expect(
      controller.serveById(
        4,
        {
          user: { id: 2, email: 'v@uncp.edu.pe', role: 'viewer' },
          query: {},
        } as never,
        mockResponse() as never,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('maneja errores en el stream de S3 sin tumbar el proceso', async () => {
    findUnique.mockResolvedValueOnce({
      file_path: '2026/001-2026/convenio.pdf',
      stage: 'ETAPA_2_REGISTRO',
      opinion_request_id: null,
      agreements: { process_status: 'PUBLICADO' },
    });
    const stream = new PassThrough();
    getObjectStream.mockResolvedValueOnce({
      stream,
      contentType: 'application/pdf',
    });
    const res = mockResponse();

    await controller.serveById(
      3,
      {
        user: { id: 1, email: 'a@uncp.edu.pe', role: 'admin' },
        query: {},
      } as never,
      res as never,
    );

    expect(() => stream.emit('error', new Error('OBS reset'))).not.toThrow();
    expect(res.statusCode).toBe(502);
  });
});
