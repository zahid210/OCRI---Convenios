import {
  Controller,
  Get,
  Logger,
  Param,
  Req,
  Res,
  UnauthorizedException,
  NotFoundException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { extname, basename } from 'path';
import { Roles } from '../auth/decorators/roles.decorator';
import { READ_ROLES } from '../auth/role-sets';
import { StorageService } from '../common/storage/storage.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  isRestrictedRole,
  isVisibleToRestricted,
  VIEWER_ALLOWED_DOC_CODES,
} from '../common/visibility';
import { sanitizeDownloadName } from '../common/document-view';
import { ParsePositiveIntPipe } from '../common/pipes/parse-positive-int.pipe';

interface AuthenticatedRequest extends Request {
  user?: {
    id: number;
    email: string;
    role: string;
  };
}

/**
 * Repositorio institucional de documentos (protegido).
 *
 * Autenticación: delegada al `JwtAuthGuard` + `RolesGuard` globales mediante
 * `Authorization: Bearer <jwt>` y `@Roles(...READ_ROLES)`.
 *
 * Todos los archivos se sirven por id de documento (`GET /resoluciones/by-id/:docId`):
 * el backend resuelve la ruta interna a partir de `documents`, de modo que el
 * cliente nunca manipula ni conoce `file_path`.
 */
@Controller('resoluciones')
export class FilesController {
  private readonly logger = new Logger(FilesController.name);

  constructor(
    private readonly storage: StorageService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Sirve los bytes del objeto desde el bucket a través del backend (sin 302).
   * Los PDF se sirven inline; el resto fuerza descarga.
   */
  private async pipeObject(
    res: Response,
    relPath: string,
    downloadName?: string,
  ) {
    const remote = await this.storage.getObjectStream(relPath);
    if (!remote) {
      throw new NotFoundException('El archivo solicitado no existe.');
    }

    res.setHeader('Content-Type', remote.contentType);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const realExt = extname(relPath).toLowerCase();
    if (downloadName) {
      const safeName = enforceExtension(
        sanitizeDownloadName(downloadName),
        realExt,
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeName}"`,
      );
    } else if (realExt === '.pdf') {
      res.setHeader('Content-Disposition', 'inline');
    } else {
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${sanitizeDownloadName(basename(relPath))}"`,
      );
    }
    if (remote.length !== undefined) {
      res.setHeader('Content-Length', String(remote.length));
    }

    const stream = remote.stream as NodeJS.ReadableStream & {
      destroy?: (error?: Error) => void;
    };
    stream.on('error', (err) => {
      this.logger.error(
        `Error transmitiendo archivo desde S3: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (!res.headersSent) {
        res.status(502).json({ message: 'No se pudo leer el archivo.' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    res.on('close', () => {
      if (!res.writableEnded && typeof stream.destroy === 'function') {
        stream.destroy();
      }
    });

    return stream.pipe(res);
  }

  /**
   * Descarga por id de documento. El rol `viewer` solo accede a documentos de
   * convenios formalizados y nunca a documentos internos de Etapa 1 ni
   * solicitudes de opinión.
   */
  @Roles(...READ_ROLES)
  @Get('by-id/:docId')
  async serveById(
    @Param('docId', ParsePositiveIntPipe) docId: number,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const user = req.user;
    if (!user) {
      throw new UnauthorizedException('Token de acceso requerido.');
    }

    const doc = await this.prisma.documents.findUnique({
      where: { id: BigInt(docId) },
      select: {
        file_path: true,
        stage: true,
        opinion_request_id: true,
        adenda_id: true,
        document_types: { select: { code: true } },
        adendas: { select: { status: true } },
        agreements: { select: { process_status: true } },
      },
    });
    if (!doc || !doc.file_path) {
      throw new NotFoundException(`Documento #${docId} no encontrado.`);
    }

    const docCode = doc.document_types?.code;
    if (
      isRestrictedRole(user.role) &&
      (!isVisibleToRestricted(doc.agreements?.process_status) ||
        doc.stage === 'ETAPA_1_PROPUESTA' ||
        doc.opinion_request_id != null ||
        (doc.adenda_id != null && doc.adendas?.status !== 'REGISTRADA') ||
        (docCode != null &&
          !(VIEWER_ALLOWED_DOC_CODES as readonly string[]).includes(docCode)))
    ) {
      throw new NotFoundException(`Documento #${docId} no encontrado.`);
    }

    const rawName = req.query.name;
    const downloadName =
      typeof rawName === 'string' && rawName.length > 0 ? rawName : undefined;

    return this.pipeObject(res, doc.file_path, downloadName);
  }
}

/**
 * Conserva la extensión real del objeto almacenado cuando el cliente sugiere
 * un nombre vía `?name=`, evitando que un PDF se descargue como `.html`/`.exe`.
 */
function enforceExtension(safeName: string, realExt: string): string {
  if (!realExt || safeName.toLowerCase().endsWith(realExt)) {
    return safeName;
  }
  const existingExt = extname(safeName);
  const base =
    existingExt && /^\.[a-z0-9]{1,8}$/i.test(existingExt)
      ? safeName.slice(0, -existingExt.length)
      : safeName;
  return `${base || 'documento'}${realExt}`;
}
