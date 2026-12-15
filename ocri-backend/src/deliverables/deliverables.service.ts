import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { extname } from 'path';
import { PrismaService } from '../prisma/prisma.service';
import {
  serializeBigInt,
  validateTransition,
  MAX_DELIVERABLE_OBSERVATIONS,
} from '../common/process.constants';
import {
  UploadFile,
  storeUploadedDocument,
  normalizeUploadName,
} from '../common/uploads.config';
import {
  PdfMergerService,
  normalizeOficioNumber,
} from '../common/pdf-merger.service';
import { StorageService } from '../common/storage/storage.service';
import { buildSolicitudHtml, SolicitudType } from './solicitud-html';
import { isRestrictedRole, isVisibleToRestricted } from '../common/visibility';
import {
  stripDocumentFilePath,
  stripDocumentFilePaths,
} from '../common/document-view';

const DOC_TYPE_BY_DELIVERABLE: Record<string, string> = {
  PLAN_DE_TRABAJO: 'PLAN_DE_TRABAJO',
  INFORME_SEMESTRAL: 'INFORME_SEMESTRAL',
  INFORME_FINAL: 'INFORME_FINAL',
};

/** Tipo de documento (document_types.code) del oficio de solicitud por entregable. */
const SOLICITUD_DOC_TYPE_BY_DELIVERABLE: Record<SolicitudType, string> = {
  PLAN_DE_TRABAJO: 'SOLICITUD_PLAN_TRABAJO',
  INFORME_SEMESTRAL: 'SOLICITUD_INFORME_SEMESTRAL',
  INFORME_FINAL: 'SOLICITUD_INFORME_FINAL',
};

/** Nombre visible de cada entregable para sus documentos de solicitud. */
const SOLICITUD_NAME_BY_DELIVERABLE: Record<SolicitudType, string> = {
  PLAN_DE_TRABAJO: 'Plan de Trabajo',
  INFORME_SEMESTRAL: 'Informe Semestral',
  INFORME_FINAL: 'Informe Final',
};

@Injectable()
export class DeliverablesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly pdfMerger: PdfMergerService,
  ) {}

  private async getAgreementOrThrow(agreementId: number) {
    const agreement = await this.prisma.agreements.findUnique({
      where: { id: BigInt(agreementId) },
    });
    if (!agreement) {
      throw new NotFoundException('Convenio no encontrado');
    }
    return agreement;
  }

  private assertInMonitoring(processStatus: string) {
    if (processStatus !== 'PUBLICADO' && processStatus !== 'EN_SEGUIMIENTO') {
      throw new BadRequestException(
        `El seguimiento opera sobre convenios PUBLICADOS o EN_SEGUIMIENTO. Estado actual: ${processStatus}`,
      );
    }
  }

  /**
   * Confinamiento de lectura (B7-1): el rol restringido (`viewer`) solo accede a
   * entregables de convenios formalizados. Responde 404 para no confirmar la
   * existencia de convenios en trámite, igual que el resto de lecturas.
   */
  private assertReadableByRole(processStatus: string, role?: string): void {
    if (isRestrictedRole(role) && !isVisibleToRestricted(processStatus)) {
      throw new NotFoundException('Entregable no encontrado');
    }
  }

  private async lockAgreementRow(
    tx: Prisma.TransactionClient,
    agreementId: bigint,
  ): Promise<void> {
    if (typeof tx.$queryRaw === 'function') {
      await tx.$queryRaw`SELECT id FROM agreements WHERE id = ${agreementId} FOR UPDATE`;
    }
  }

  private async logEvent(
    tx: Prisma.TransactionClient,
    agreementId: bigint,
    eventType: string,
    description: string,
    userId?: number,
    metadata?: Record<string, unknown>,
  ) {
    await tx.process_events.create({
      data: {
        agreement_id: agreementId,
        event_type: eventType,
        description: description ? description.slice(0, 500) : '',
        actor_user_id: userId ? BigInt(userId) : null,
        ...(metadata
          ? { metadata: JSON.parse(JSON.stringify(metadata)) as never }
          : {}),
        occurred_at: new Date(),
      },
    });
  }

  private async evaluateMonitoringCompletion(
    tx: Prisma.TransactionClient,
    agreementId: bigint,
  ): Promise<{
    ready: boolean;
    reason?: string;
    totalDeliverables: number;
  }> {
    const deliverables = await tx.deliverables.findMany({
      where: { agreement_id: agreementId },
    });

    const pending = deliverables.filter((d) => d.status !== 'REGISTRADO');
    if (pending.length > 0) {
      return {
        ready: false,
        reason: `No se puede concluir: hay ${pending.length} entregable(s) sin registrar (${pending.map((d) => `${d.title}: ${d.status}`).join(', ')}).`,
        totalDeliverables: deliverables.length,
      };
    }

    const hasFinalReport = deliverables.some(
      (d) => d.type === 'INFORME_FINAL' && d.status === 'REGISTRADO',
    );
    if (!hasFinalReport) {
      return {
        ready: false,
        reason:
          'No se puede concluir el seguimiento sin haber solicitado y registrado el Informe Final.',
        totalDeliverables: deliverables.length,
      };
    }

    const openAdendasCount = tx.adendas
      ? await tx.adendas.count({
          where: { agreement_id: agreementId, status: 'EN_OPINIONES' },
        })
      : 0;
    if (openAdendasCount > 0) {
      return {
        ready: false,
        reason:
          'No se puede concluir el seguimiento: existe una adenda en curso pendiente de registro o cancelación.',
        totalDeliverables: deliverables.length,
      };
    }

    return { ready: true, totalDeliverables: deliverables.length };
  }

  /**
   * Si todos los entregables están REGISTRADOS y existe Informe Final
   * registrado, concluye automáticamente la etapa de seguimiento (E3).
   */
  private async concludeIfComplete(
    tx: Prisma.TransactionClient,
    agreementId: bigint,
    userId?: number,
    options?: { throwIfNotReady?: boolean },
  ): Promise<boolean> {
    const agreement = await tx.agreements.findUnique({
      where: { id: agreementId },
      select: { process_status: true },
    });

    if (!agreement || agreement.process_status !== 'EN_SEGUIMIENTO') {
      return false;
    }

    const check = await this.evaluateMonitoringCompletion(tx, agreementId);
    if (!check.ready) {
      if (options?.throwIfNotReady && check.reason) {
        throw new BadRequestException(check.reason);
      }
      return false;
    }

    validateTransition('EN_SEGUIMIENTO', 'SEGUIMIENTO_CONCLUIDO');

    const now = new Date();
    await tx.agreements.update({
      where: { id: agreementId },
      data: {
        process_status: 'SEGUIMIENTO_CONCLUIDO',
        stage: 'ETAPA_3_SEGUIMIENTO',
        monitoring_concluded_at: now,
        updated_at: now,
      },
    });

    await this.logEvent(
      tx,
      agreementId,
      'SEGUIMIENTO_CONCLUIDO',
      'Seguimiento concluido: plan de trabajo e informes fueron recibidos, validados y registrados en su totalidad, incluido el informe final.',
      userId,
      { total_deliverables: check.totalDeliverables },
    );

    return true;
  }

  // ─── E3 · Oficio de solicitud autogenerado ─────────────────────────────────

  /**
   * Arma el contexto del oficio de solicitud (datos, N° de oficio autogenerado
   * y HTML editable) para un deliverable. Lo usan tanto el generador del PDF
   * como el endpoint de plantilla para edición.
   */
  private async buildSolicitudContext(deliverable: {
    type: string;
    period?: string | null;
    agreements: {
      tramite_code: string | null;
      title: string | null;
      created_at: Date | null;
      institutions?: { name: string | null } | null;
      responsables?: {
        side: string;
        name?: string | null;
        role?: string | null;
      }[];
    };
  }) {
    const type = deliverable.type as SolicitudType;
    const agreement = deliverable.agreements;
    const tramiteCode = agreement.tramite_code ?? '';
    const seq = tramiteCode.split('-')[0] || '000';
    // B7-6 · El año del N° de oficio se deriva del convenio (`NNNN-YYYY`), no
    // del reloj del servidor: una solicitud sobre un convenio 2025 debe seguir
    // numerándose con 2025 aunque se emita en 2026.
    const yearFromTramite = tramiteCode.match(/-(\d{4})$/)?.[1];
    const year =
      yearFromTramite ??
      (agreement.created_at
        ? String(agreement.created_at.getFullYear())
        : String(new Date().getFullYear()));
    const prefix =
      type === 'PLAN_DE_TRABAJO'
        ? 'PLAN'
        : type === 'INFORME_FINAL'
          ? 'INF-FIN'
          : 'INF-SEM';
    const oficioNumber = normalizeOficioNumber(`${prefix}-${seq}-${year}`);

    const responsable = (agreement.responsables ?? []).find(
      (r) => r.side === 'CONTRAPARTE',
    );

    const [assets, firmaSello] = await Promise.all([
      this.pdfMerger.getOficioOpinionAssets(),
      this.pdfMerger.getOficioSignatureStamp(),
    ]);

    const name = `Oficio de Solicitud de ${SOLICITUD_NAME_BY_DELIVERABLE[type]}${
      deliverable.period ? ` (${deliverable.period})` : ''
    }`;

    const bodyHtml = buildSolicitudHtml({
      assets: { ...assets, firmaSello },
      title:
        agreement.title ?? 'convenio de cooperaci&oacute;n interinstitucional',
      institutionName: agreement.institutions?.name ?? '',
      responsableName: responsable?.name ?? undefined,
      responsableRole: responsable?.role ?? undefined,
      tramiteCode,
      type,
      period: deliverable.period ?? undefined,
      oficioNumber,
    });

    return {
      type,
      tramiteCode,
      oficioNumber,
      name,
      bodyHtml,
      createdAt: agreement.created_at,
    };
  }

  /**
   * Devuelve el borrador editable del oficio de solicitud (cuerpo HTML y CSS
   * de la plantilla, más el N° de oficio autogenerado) para previsualizarlo y
   * editarlo desde la misma sección usada para los demás oficios.
   */
  async getRequestDocumentTemplate(deliverableId: number, role?: string) {
    const deliverable = await this.prisma.deliverables.findUnique({
      where: { id: BigInt(deliverableId) },
      include: {
        agreements: {
          include: {
            institutions: true,
            responsables: { orderBy: { id: 'asc' } },
          },
        },
      },
    });

    if (!deliverable) {
      throw new NotFoundException(`Entregable #${deliverableId} no encontrado`);
    }

    // B7-1: el rol restringido no debe ver la plantilla de convenios en trámite.
    this.assertReadableByRole(deliverable.agreements.process_status, role);

    const [context, css] = await Promise.all([
      this.buildSolicitudContext(deliverable),
      this.pdfMerger.getOficioOpinionTemplateCss(),
    ]);

    return {
      html: context.bodyHtml,
      css,
      oficio_number: context.oficioNumber,
    };
  }

  /**
   * Genera (o regenera) el oficio de solicitud de un entregable de
   * seguimiento. Se renderiza con la misma plantilla de los oficios de
   * opinión, se almacena en uploads/ y se adjunta como documento de SALIDA.
   *
   * Se invoca siempre de forma explícita (botón "Generar Documento de
   * Solicitud"): ya no hay flujo automático al iniciar seguimiento.
   *
   * - Sin opciones: genera solo si todavía no existe (idempotente).
   * - Con `replace: true`: reemplaza el oficio anterior (se puede regenerar).
   * - Con `bodyHtml`/`oficio_number`: usa el contenido editado por el usuario.
   */
  async generateRequestDocument(
    deliverableId: number,
    userId?: number,
    opts: {
      replace?: boolean;
      bodyHtml?: string;
      oficio_number?: string;
    } = {},
  ) {
    const deliverable = await this.prisma.deliverables.findUnique({
      where: { id: BigInt(deliverableId) },
      include: {
        agreements: {
          include: {
            institutions: true,
            responsables: { orderBy: { id: 'asc' } },
          },
        },
      },
    });

    if (!deliverable) {
      throw new NotFoundException(`Entregable #${deliverableId} no encontrado`);
    }

    this.assertInMonitoring(deliverable.agreements.process_status);
    await this.assertWorkPlanRegisteredIfReport(
      deliverable.agreement_id,
      deliverable.type,
    );

    if (opts.replace || opts.bodyHtml) {
      if (
        deliverable.status !== 'SOLICITADO' &&
        deliverable.status !== 'ACEPTADO' &&
        deliverable.status !== 'OBSERVADO'
      ) {
        throw new BadRequestException(
          'El oficio de solicitud solo puede generarse o editarse mientras la solicitud está en SOLICITADO, ACEPTADO u OBSERVADO (antes de remitir el entregable).',
        );
      }
    } else {
      const existing = await this.prisma.documents.findFirst({
        where: { deliverable_id: deliverable.id, direction: 'SALIDA' },
      });
      if (existing) return serializeBigInt(stripDocumentFilePath(existing));
    }

    const context = await this.buildSolicitudContext(deliverable);
    const oficioNumber = opts.oficio_number
      ? normalizeOficioNumber(opts.oficio_number)
      : context.oficioNumber;
    const bodyHtml = opts.bodyHtml ?? context.bodyHtml;
    const type = context.type;

    // Consulta cualquier oficio previo del entregable antes de renderizar el
    // nuevo PDF para conservar el nombre exacto sin sufijos (1) al reemplazarlo.
    const previousDocs =
      opts.replace || opts.bodyHtml
        ? await this.prisma.documents.findMany({
            where: { deliverable_id: deliverable.id, direction: 'SALIDA' },
            select: { id: true, file_path: true },
          })
        : [];

    // B7-3 · Se genera el PDF nuevo ANTES de tocar el previo: si el render
    // falla, el oficio anterior permanece intacto (antes se borraba primero y
    // un fallo dejaba al entregable sin oficio).
    const filename = await this.pdfMerger.renderOficioOpinionPdf(
      bodyHtml,
      oficioNumber,
      context.tramiteCode,
      context.createdAt,
      {
        agreementId: deliverable.agreement_id,
        ...(previousDocs.length > 0
          ? { ignorePaths: previousDocs.map((d) => d.file_path) }
          : {}),
      },
    );

    const docType = await this.prisma.document_types.findUnique({
      where: { code: SOLICITUD_DOC_TYPE_BY_DELIVERABLE[type] },
    });

    let replacedPaths: string[] = [];
    const doc = await this.prisma
      .$transaction(async (tx) => {
        // Reset en cada intento: si Prisma reintenta la transacción, no deben
        // quedar rutas de un intento anterior (purga errónea del oficio vigente).
        replacedPaths = [];

        // Dentro de la misma transacción: borrar el previo y crear el nuevo
        // son atómicos, así que nunca queda un estado intermedio sin oficio.
        if (opts.replace || opts.bodyHtml) {
          const prev = await tx.documents.findMany({
            where: { deliverable_id: deliverable.id, direction: 'SALIDA' },
            select: { id: true, file_path: true },
          });
          if (prev.length > 0) {
            replacedPaths = prev.map((d) => d.file_path);
            await tx.documents.deleteMany({
              where: { id: { in: prev.map((d) => d.id) } },
            });
          }
        }

        const created = await tx.documents.create({
          data: {
            agreements: { connect: { id: deliverable.agreement_id } },
            deliverables: { connect: { id: deliverable.id } },
            name: context.name,
            file_path: filename,
            original_name: `${oficioNumber}.pdf`,
            extension: 'pdf',
            document_types: docType
              ? { connect: { id: docType.id } }
              : undefined,
            direction: 'SALIDA',
            stage: 'ETAPA_3_SEGUIMIENTO',
            uploaded_by:
              userId != null ? { connect: { id: BigInt(userId) } } : undefined,
            created_at: new Date(),
            updated_at: new Date(),
          },
        });

        if (deliverable.status === 'OBSERVADO') {
          await tx.deliverables.update({
            where: { id: deliverable.id },
            data: { status: 'SOLICITADO', updated_at: new Date() },
          });
        }

        await this.logEvent(
          tx,
          deliverable.agreement_id,
          'DOCUMENTO_SOLICITUD_GENERADO',
          `${context.name} generado (${oficioNumber}).`,
          userId,
          { deliverable_type: type, oficio_number: oficioNumber },
        );

        return created;
      })
      .catch(async (err) => {
        // El PDF ya estaba en OBS: si la transacción falla, se purga.
        try {
          await this.storage.removeRel(filename);
        } catch {
          // best-effort: si el borrado falla queda un objeto huérfano.
        }
        throw err;
      });

    // Purga de los objetos reemplazados DESPUÉS del commit, best-effort: si el
    // borrado en el bucket falla queda un objeto huérfano, pero la BD ya es
    // consistente (el oficio nuevo es el vigente).
    for (const path of replacedPaths) {
      if (path && path !== filename) {
        try {
          await this.storage.removeRel(path);
        } catch {
          // best-effort: objeto ausente o ya borrado en el bucket.
        }
      }
    }

    // No se expone la ruta interna del storage; la descarga va por docId
    // (Fase 2 · H2.2 / Fase 3 · F3-2).
    return serializeBigInt(stripDocumentFilePath(doc));
  }

  // ─── E3 · Cargar oficio de solicitud ya elaborado (sin editor) ──────────────

  /**
   * Adjunta el oficio de solicitud de un entregable cuando el usuario ya lo
   * tiene elaborado (redactado y firmado fuera del sistema), en lugar de
   * generarlo con el editor. Solo se permite mientras el entregable está
   * `SOLICITADO` y aún no existe ningún documento de solicitud: el reemplazo
   * de un oficio ya adjuntado sigue pasando por `generateRequestDocument`.
   */
  private async loadActiveDeliverableWithAgreement(deliverableId: number) {
    const deliverable = await this.prisma.deliverables.findUnique({
      where: { id: BigInt(deliverableId) },
      include: {
        agreements: {
          select: {
            tramite_code: true,
            created_at: true,
            process_status: true,
          },
        },
      },
    });

    if (!deliverable) {
      throw new NotFoundException(`Entregable #${deliverableId} no encontrado`);
    }

    this.assertInMonitoring(deliverable.agreements.process_status);
    await this.assertWorkPlanRegisteredIfReport(
      deliverable.agreement_id,
      deliverable.type,
    );
    return deliverable;
  }

  async cargarSolicitud(
    deliverableId: number,
    file: UploadFile,
    userId?: number,
  ) {
    const deliverable =
      await this.loadActiveDeliverableWithAgreement(deliverableId);

    if (
      deliverable.status !== 'SOLICITADO' &&
      deliverable.status !== 'OBSERVADO'
    ) {
      throw new BadRequestException(
        `El oficio de solicitud solo puede cargarse mientras el entregable está en SOLICITADO u OBSERVADO. Estado actual: ${deliverable.status}`,
      );
    }

    const previousDocs = await this.prisma.documents.findMany({
      where: { deliverable_id: deliverable.id, direction: 'SALIDA' },
      select: { id: true, file_path: true },
    });
    if (previousDocs.length > 0 && deliverable.status !== 'OBSERVADO') {
      throw new BadRequestException(
        'Este entregable ya tiene un oficio de solicitud. Use la edición del documento para reemplazarlo.',
      );
    }

    if (!file) {
      throw new BadRequestException(
        'Debe adjuntar el archivo del oficio de solicitud.',
      );
    }

    const originalName = normalizeUploadName(file.originalname);
    const type = deliverable.type;
    // B7-8 · `extname` devuelve '' cuando no hay extensión (a diferencia de
    // `split('.').pop()`, que devolvía el nombre completo como "extensión").
    const extension = extname(originalName).replace(/^\./, '').slice(0, 10);

    const relPath = await storeUploadedDocument(
      this.storage,
      file,
      deliverable.agreements?.tramite_code ?? null,
      deliverable.agreements?.created_at ?? null,
      {
        agreementId: deliverable.agreement_id,
        ...(previousDocs.length > 0
          ? { ignorePaths: previousDocs.map((d) => d.file_path) }
          : {}),
      },
    );

    let replacedDocs: Array<{ id: bigint; file_path: string }> = [];

    const doc = await this.prisma
      .$transaction(async (tx) => {
        await this.lockAgreementRow(tx, deliverable.agreement_id);

        const freshDeliverable = await tx.deliverables.findUnique({
          where: { id: deliverable.id },
          select: { status: true },
        });
        const currentStatus = freshDeliverable?.status ?? deliverable.status;
        if (currentStatus !== 'SOLICITADO' && currentStatus !== 'OBSERVADO') {
          throw new BadRequestException(
            `El oficio de solicitud solo puede cargarse mientras el entregable está en SOLICITADO u OBSERVADO. Estado actual: ${currentStatus}`,
          );
        }

        const txPreviousDocs = await tx.documents.findMany({
          where: { deliverable_id: deliverable.id, direction: 'SALIDA' },
          select: { id: true, file_path: true },
        });
        if (txPreviousDocs.length > 0 && currentStatus !== 'OBSERVADO') {
          throw new BadRequestException(
            'Este entregable ya tiene un oficio de solicitud. Use la edición del documento para reemplazarlo.',
          );
        }
        replacedDocs = txPreviousDocs;

        if (txPreviousDocs.length > 0) {
          await tx.documents.deleteMany({
            where: { id: { in: txPreviousDocs.map((d) => d.id) } },
          });
        }

        const docType = await tx.document_types.findUnique({
          where: { code: SOLICITUD_DOC_TYPE_BY_DELIVERABLE[type] },
        });

        const created = await tx.documents.create({
          data: {
            agreements: { connect: { id: deliverable.agreement_id } },
            deliverables: { connect: { id: deliverable.id } },
            name: `Oficio de Solicitud de ${
              SOLICITUD_NAME_BY_DELIVERABLE[type]
            }${deliverable.period ? ` (${deliverable.period})` : ''}`,
            file_path: relPath,
            original_name: originalName,
            extension,
            document_types: docType
              ? { connect: { id: docType.id } }
              : undefined,
            direction: 'SALIDA',
            stage: 'ETAPA_3_SEGUIMIENTO',
            uploaded_by:
              userId != null ? { connect: { id: BigInt(userId) } } : undefined,
            created_at: new Date(),
            updated_at: new Date(),
          },
        });

        if (deliverable.status === 'OBSERVADO') {
          await tx.deliverables.update({
            where: { id: deliverable.id },
            data: { status: 'SOLICITADO', updated_at: new Date() },
          });
        }

        await this.logEvent(
          tx,
          deliverable.agreement_id,
          'DOCUMENTO_SOLICITUD_CARGADO',
          `${created.name} cargado por OCRI (sin editar).`,
          userId,
          { deliverable_type: type, original_name: originalName },
        );

        return created;
      })
      .catch(async (err) => {
        // El archivo ya estaba en OBS: si la transacción falla, se purga.
        try {
          await this.storage.removeRel(relPath);
        } catch {
          // best-effort: si el borrado falla queda un objeto huérfano.
        }
        throw err;
      });

    // Purga de los oficios reemplazados en OBS después del commit.
    for (const prev of replacedDocs) {
      if (prev.file_path && prev.file_path !== relPath) {
        try {
          await this.storage.removeRel(prev.file_path);
        } catch {
          // best-effort
        }
      }
    }

    return serializeBigInt(stripDocumentFilePath(doc));
  }

  // ─── E3 · Solicitar Plan de Trabajo ────────────────────────────────────────

  async requestWorkPlan(agreementId: number, userId?: number) {
    const agreement = await this.getAgreementOrThrow(agreementId);
    this.assertInMonitoring(agreement.process_status);

    const result = await this.prisma.$transaction(async (tx) => {
      // Bloquea la fila padre para serializar solicitudes simultáneas bajo
      // REPEATABLE READ y evitar crear dos Planes de Trabajo concurrentes.
      await this.lockAgreementRow(tx, BigInt(agreementId));

      const freshAgreement = await tx.agreements.findUnique({
        where: { id: BigInt(agreementId) },
        select: { process_status: true },
      });
      const currentProcessStatus =
        freshAgreement?.process_status ?? agreement.process_status;
      this.assertInMonitoring(currentProcessStatus);

      let d = await tx.deliverables.findFirst({
        where: { agreement_id: BigInt(agreementId), type: 'PLAN_DE_TRABAJO' },
        orderBy: { id: 'desc' },
      });

      if (d) {
        if (d.status === 'REGISTRADO') {
          throw new BadRequestException(
            'El Plan de Trabajo ya fue registrado; no es necesario volver a solicitarlo.',
          );
        }
        if (currentProcessStatus === 'EN_SEGUIMIENTO') {
          return d;
        }
      } else {
        d = await tx.deliverables.create({
          data: {
            agreement_id: BigInt(agreementId),
            type: 'PLAN_DE_TRABAJO',
            title: 'Plan de Trabajo',
            status: 'SOLICITADO',
            requested_at: new Date(),
          },
        });
      }

      await this.logEvent(
        tx,
        BigInt(agreementId),
        'PLAN_TRABAJO_SOLICITADO',
        'OCRI solicitó a los responsables la elaboración y remisión del Plan de Trabajo. Se inicia la Etapa 3 (Seguimiento).',
        userId,
      );

      // Inicio de la Etapa 3: PUBLICADO (fin de E2) -> EN_SEGUIMIENTO (con guarda de estado)
      if (currentProcessStatus === 'PUBLICADO') {
        validateTransition('PUBLICADO', 'EN_SEGUIMIENTO');
        const transitioned =
          typeof tx.agreements.updateMany === 'function'
            ? await tx.agreements.updateMany({
                where: {
                  id: BigInt(agreementId),
                  process_status: 'PUBLICADO',
                },
                data: {
                  process_status: 'EN_SEGUIMIENTO',
                  stage: 'ETAPA_3_SEGUIMIENTO',
                  updated_at: new Date(),
                },
              })
            : (await tx.agreements.update({
                where: { id: BigInt(agreementId) },
                data: {
                  process_status: 'EN_SEGUIMIENTO',
                  stage: 'ETAPA_3_SEGUIMIENTO',
                  updated_at: new Date(),
                },
              }),
              { count: 1 });
        if (transitioned.count > 0) {
          await this.logEvent(
            tx,
            BigInt(agreementId),
            'SEGUIMIENTO_INICIADO',
            'El convenio pasó a EN_SEGUIMIENTO (Etapa 3 · Seguimiento).',
            userId,
          );
        }
      }

      return d;
    });

    // El oficio de solicitud NO se autogenera: el usuario debe pulsar
    // "Generar Documento de Solicitud" en la ficha del entregable, que llama a
    // `generateRequestDocument` con el contenido editado.
    return serializeBigInt(result);
  }

  // ─── E3 · Solicitar informe (semestral o final) ────────────────────────────

  async requestReport(
    agreementId: number,
    type: 'INFORME_SEMESTRAL' | 'INFORME_FINAL',
    period?: string,
    userId?: number,
  ) {
    const agreement = await this.getAgreementOrThrow(agreementId);
    this.assertInMonitoring(agreement.process_status);

    const label =
      type === 'INFORME_SEMESTRAL'
        ? `Informe Semestral${period ? ` (${period})` : ''}`
        : 'Informe Final';

    const deliverable = await this.prisma.$transaction(async (tx) => {
      // Bloquea la fila padre para serializar solicitudes concurrentes y
      // evitar duplicación de Informe Final o Informe Semestral del mismo periodo.
      await this.lockAgreementRow(tx, BigInt(agreementId));

      // Los informes solo se habilitan cuando todos los Planes de Trabajo
      // (incluido el de una posible adenda de prórroga) están REGISTRADOS.
      const plans = await tx.deliverables.findMany({
        where: { agreement_id: BigInt(agreementId), type: 'PLAN_DE_TRABAJO' },
        select: { status: true },
      });
      if (plans.length === 0 || plans.some((p) => p.status !== 'REGISTRADO')) {
        throw new BadRequestException(
          'Los informes se habilitan cuando el Plan de Trabajo ha sido aprobado y registrado (estado REGISTRADO).',
        );
      }

      if (type === 'INFORME_SEMESTRAL' && period) {
        const pending = await tx.deliverables.findFirst({
          where: {
            agreement_id: BigInt(agreementId),
            type: 'INFORME_SEMESTRAL',
            status: 'SOLICITADO',
            period,
          },
        });
        if (pending) {
          return pending;
        }
      }

      if (type === 'INFORME_FINAL') {
        const existing = await tx.deliverables.findFirst({
          where: { agreement_id: BigInt(agreementId), type: 'INFORME_FINAL' },
        });
        if (existing) {
          return existing;
        }
      }

      const d = await tx.deliverables.create({
        data: {
          agreement_id: BigInt(agreementId),
          type,
          title: label,
          status: 'SOLICITADO',
          period: period ?? null,
          requested_at: new Date(),
        },
      });

      await this.logEvent(
        tx,
        BigInt(agreementId),
        'INFORME_SOLICITADO',
        `OCRI solicitó a los responsables: ${label}.`,
        userId,
        { type, period: period ?? null },
      );

      return d;
    });

    // Igual que el Plan de Trabajo: el oficio se genera al pulsar el botón en
    // la ficha del entregable, no al solicitar el informe.
    return serializeBigInt(deliverable);
  }

  // ─── E3 · Responsables remiten entregable (con versionado) ────────────────

  /** Remisión directa del Plan de Trabajo usando el convenio como referencia. */
  async submitWorkPlan(agreementId: number, file: UploadFile, userId?: number) {
    const deliverable = await this.getWorkPlanDeliverable(agreementId);
    return this.submitDeliverable(Number(deliverable.id), file, userId);
  }

  async submitDeliverable(
    deliverableId: number,
    filesOrFile: UploadFile | UploadFile[],
    userId?: number,
    responseDate?: string,
  ) {
    const deliverable =
      await this.loadActiveDeliverableWithAgreement(deliverableId);

    if (deliverable.status !== 'ACEPTADO') {
      throw new BadRequestException(
        `El entregable solo puede remitirse cuando su solicitud fue validada (ACEPTADO). Estado actual: ${deliverable.status}`,
      );
    }

    const files = Array.isArray(filesOrFile) ? filesOrFile : [filesOrFile];
    if (files.length === 0 || !files[0]) {
      throw new BadRequestException(
        'Debe adjuntar al menos un archivo de respuesta del entregable.',
      );
    }

    const uploadedEntries: Array<{
      relPath: string;
      originalName: string;
    }> = [];

    // Sube los archivos ANTES de la transacción: no se mantiene un lock de BD
    // durante el I/O de red; si la transacción o una subida posterior falla, se purgan.
    try {
      for (const file of files) {
        const originalName = normalizeUploadName(file.originalname);
        const relPath = await storeUploadedDocument(
          this.storage,
          file,
          deliverable.agreements?.tramite_code ?? null,
          deliverable.agreements?.created_at ?? null,
          {
            agreementId: deliverable.agreement_id,
          },
        );
        uploadedEntries.push({ relPath, originalName });
      }
    } catch (err) {
      for (const item of uploadedEntries) {
        try {
          await this.storage.removeRel(item.relPath);
        } catch {
          // best-effort
        }
      }
      throw err;
    }

    let previousDocs: Array<{ id: bigint; file_path: string }> = [];
    const updated = await this.prisma
      .$transaction(async (tx) => {
        const guard = await tx.deliverables.updateMany({
          where: { id: deliverable.id, status: 'ACEPTADO' },
          data: { updated_at: new Date() },
        });
        if (guard.count === 0) {
          throw new ConflictException(
            'El entregable ya fue modificado de forma concurrente.',
          );
        }

        previousDocs = await tx.documents.findMany({
          where: { deliverable_id: deliverable.id, direction: 'ENTRADA' },
          select: { id: true, file_path: true },
        });
        if (previousDocs.length > 0) {
          await tx.documents.deleteMany({
            where: { id: { in: previousDocs.map((d) => d.id) } },
          });
        }

        const docTypeCode = DOC_TYPE_BY_DELIVERABLE[deliverable.type];
        const docType = docTypeCode
          ? await tx.document_types.findUnique({ where: { code: docTypeCode } })
          : null;

        const nextVersion = deliverable.version;
        const now = new Date();
        let submittedAt = now;
        if (responseDate?.trim()) {
          const m = responseDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
          if (m) {
            submittedAt = new Date(
              Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0),
            );
          } else {
            const parsed = new Date(responseDate.trim());
            if (!Number.isNaN(parsed.getTime())) {
              submittedAt = parsed;
            }
          }
        }

        if (uploadedEntries.length > 0) {
          await tx.documents.createMany({
            data: uploadedEntries.map((item) => ({
              agreement_id: deliverable.agreement_id,
              deliverable_id: deliverable.id,
              name: deliverable.title,
              file_path: item.relPath,
              original_name: item.originalName,
              extension: extname(item.originalName)
                .replace(/^\./, '')
                .slice(0, 10),
              document_type_id: docType ? docType.id : null,
              direction: 'ENTRADA' as const,
              stage: 'ETAPA_3_SEGUIMIENTO' as const,
              uploaded_by_id: userId != null ? BigInt(userId) : null,
              created_at: now,
              updated_at: now,
            })),
          });
        }

        const d = await tx.deliverables.update({
          where: { id: deliverable.id },
          data: {
            status: 'REGISTRADO',
            submitted_at: submittedAt,
            registered_at: now,
            updated_at: now,
          },
        });

        await this.logEvent(
          tx,
          deliverable.agreement_id,
          'ENTREGABLE_REGISTRADO',
          `OCRI recibió y registró: ${deliverable.title} (${uploadedEntries.length} archivo(s), versión ${nextVersion}).`,
          userId,
          {
            deliverable_type: deliverable.type,
            files_count: uploadedEntries.length,
            original_names: uploadedEntries.map((e) => e.originalName),
            version: nextVersion,
          },
        );

        if (deliverable.type === 'PLAN_DE_TRABAJO') {
          const agreement = await tx.agreements.findUnique({
            where: { id: deliverable.agreement_id },
            select: { process_status: true },
          });
          if (agreement && agreement.process_status === 'PUBLICADO') {
            validateTransition('PUBLICADO', 'EN_SEGUIMIENTO');
            await tx.agreements.update({
              where: { id: deliverable.agreement_id },
              data: {
                process_status: 'EN_SEGUIMIENTO',
                stage: 'ETAPA_3_SEGUIMIENTO',
                updated_at: now,
              },
            });
            await this.logEvent(
              tx,
              deliverable.agreement_id,
              'SEGUIMIENTO_INICIADO',
              'Plan de Trabajo aprobado y registrado. Inicia formalmente la etapa de seguimiento.',
              userId,
            );
          }
        }

        const monitoringConcluded = await this.concludeIfComplete(
          tx,
          deliverable.agreement_id,
          userId,
        );

        return { ...d, monitoring_concluded: monitoringConcluded };
      })
      .catch(async (err) => {
        // Los archivos ya estaban en OBS: si la transacción falla, se purgan.
        for (const item of uploadedEntries) {
          try {
            await this.storage.removeRel(item.relPath);
          } catch {
            // best-effort: si el borrado falla queda un objeto huérfano.
          }
        }
        throw err;
      });

    // Purga de las respuestas previas reemplazadas en OBS después del commit.
    const newPathSet = new Set(uploadedEntries.map((e) => e.relPath));
    for (const prev of previousDocs) {
      if (prev.file_path && !newPathSet.has(prev.file_path)) {
        try {
          await this.storage.removeRel(prev.file_path);
        } catch {
          // best-effort
        }
      }
    }

    return serializeBigInt(updated);
  }

  private async assertInMonitoringByDeliverable(agreementId: bigint) {
    const agreement = await this.prisma.agreements.findUnique({
      where: { id: agreementId },
      select: { process_status: true },
    });
    if (!agreement) {
      throw new NotFoundException('Convenio no encontrado');
    }
    this.assertInMonitoring(agreement.process_status);
  }

  /**
   * Los Informes Semestrales y el Informe Final solo pueden gestionarse (generar
   * o cargar oficio de solicitud, aceptar solicitud o remitir entregable) una vez
   * que el Plan de Trabajo se encuentra aprobado y en estado REGISTRADO.
   */
  private async assertWorkPlanRegisteredIfReport(
    agreementId: bigint,
    deliverableType: string,
  ) {
    if (deliverableType === 'PLAN_DE_TRABAJO') return;
    const plans = await this.prisma.deliverables.findMany({
      where: { agreement_id: agreementId, type: 'PLAN_DE_TRABAJO' },
      select: { status: true },
    });
    if (plans.length === 0 || plans.some((p) => p.status !== 'REGISTRADO')) {
      throw new BadRequestException(
        'Los informes se habilitan cuando el Plan de Trabajo ha sido aprobado y registrado (estado REGISTRADO).',
      );
    }
  }

  // ─── E3 · Contraparte acepta la solicitud ───────────────────────────────────

  async acceptRequest(deliverableId: number, userId?: number) {
    const deliverable = await this.prisma.deliverables.findUnique({
      where: { id: BigInt(deliverableId) },
    });

    if (!deliverable) {
      throw new NotFoundException(`Entregable #${deliverableId} no encontrado`);
    }

    await this.assertInMonitoringByDeliverable(deliverable.agreement_id);
    await this.assertWorkPlanRegisteredIfReport(
      deliverable.agreement_id,
      deliverable.type,
    );

    if (deliverable.status !== 'SOLICITADO') {
      throw new BadRequestException(
        `Solo se aceptan solicitudes en estado SOLICITADO. Estado actual: ${deliverable.status}`,
      );
    }

    const requestDocument = await this.prisma.documents.findFirst({
      where: { deliverable_id: deliverable.id, direction: 'SALIDA' },
      select: { id: true },
    });
    if (!requestDocument) {
      throw new BadRequestException(
        'La solicitud debe generarse primero: todavía no existe el oficio de solicitud del entregable.',
      );
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const guard = await tx.deliverables.updateMany({
        where: { id: deliverable.id, status: 'SOLICITADO' },
        data: { status: 'ACEPTADO', updated_at: now },
      });
      if (guard.count === 0) {
        throw new ConflictException(
          'La solicitud del entregable ya fue actualizada de forma concurrente.',
        );
      }
      const u = await tx.deliverables.findUniqueOrThrow({
        where: { id: deliverable.id },
      });
      await this.logEvent(
        tx,
        deliverable.agreement_id,
        'SOLICITUD_ACEPTADA',
        `La contraparte aceptó la solicitud de "${deliverable.title}".`,
        userId,
        { deliverable_type: deliverable.type },
      );
      return u;
    });

    return serializeBigInt(updated);
  }

  // ─── E3 · OCRI revisa: registra u observa con correcciones ────────────────

  /**
   * Revisa un entregable ya recibido (RECIBIDO): aprobar lo registra; observar
   * solicita correcciones con comentario. El documento recibido se adjunta en
   * el paso previo (submitDeliverable).
   */
  async evaluateDeliverable(
    deliverableId: number,
    decision: 'APPROVED' | 'OBSERVED',
    observations: string | undefined,
    userId?: number,
  ) {
    const deliverable = await this.prisma.deliverables.findUnique({
      where: { id: BigInt(deliverableId) },
    });

    if (!deliverable) {
      throw new NotFoundException(`Entregable #${deliverableId} no encontrado`);
    }

    await this.assertInMonitoringByDeliverable(deliverable.agreement_id);
    await this.assertWorkPlanRegisteredIfReport(
      deliverable.agreement_id,
      deliverable.type,
    );

    if (
      deliverable.status !== 'RECIBIDO' &&
      deliverable.status !== 'SOLICITADO' &&
      deliverable.status !== 'ACEPTADO'
    ) {
      throw new BadRequestException(
        `Solo se revisan entregables en estado SOLICITADO, ACEPTADO o RECIBIDO. Estado actual: ${deliverable.status}`,
      );
    }

    if (decision === 'APPROVED') {
      const submittedDoc = await this.prisma.documents.findFirst({
        where: { deliverable_id: deliverable.id, direction: 'ENTRADA' },
        select: { id: true },
      });
      if (!submittedDoc) {
        throw new BadRequestException(
          'Debe adjuntar el entregable antes de aprobarlo.',
        );
      }
    }

    if (decision === 'OBSERVED' && !observations?.trim()) {
      throw new BadRequestException(
        'Debe detallar las correcciones solicitadas al observar un entregable.',
      );
    }

    const now = new Date();
    let observedSalidaPaths: string[] = [];

    const result = await this.prisma.$transaction(async (tx) => {
      let monitoringConcluded = false;
      if (decision === 'APPROVED') {
        const guard = await tx.deliverables.updateMany({
          where: { id: deliverable.id, status: deliverable.status },
          data: {
            status: 'REGISTRADO',
            registered_at: now,
            updated_at: now,
          },
        });
        if (guard.count === 0) {
          throw new ConflictException(
            'El entregable ya fue modificado de forma concurrente.',
          );
        }

        await this.logEvent(
          tx,
          deliverable.agreement_id,
          'ENTREGABLE_REGISTRADO',
          `OCRI revisó, validó y registró: ${deliverable.title} (v${deliverable.version}).`,
          userId,
          {
            deliverable_type: deliverable.type,
            version: deliverable.version,
          },
        );

        // Auto-transition PUBLICADO -> EN_SEGUIMIENTO when PLAN_DE_TRABAJO is approved
        if (deliverable.type === 'PLAN_DE_TRABAJO') {
          const agreement = await tx.agreements.findUnique({
            where: { id: deliverable.agreement_id },
            select: { process_status: true },
          });
          if (agreement && agreement.process_status === 'PUBLICADO') {
            validateTransition('PUBLICADO', 'EN_SEGUIMIENTO');
            await tx.agreements.update({
              where: { id: deliverable.agreement_id },
              data: {
                process_status: 'EN_SEGUIMIENTO',
                stage: 'ETAPA_3_SEGUIMIENTO',
                updated_at: now,
              },
            });
            await this.logEvent(
              tx,
              deliverable.agreement_id,
              'SEGUIMIENTO_INICIADO',
              'Plan de Trabajo aprobado. Inicia formalmente la etapa de seguimiento.',
              userId,
            );
          }
        }

        monitoringConcluded = await this.concludeIfComplete(
          tx,
          deliverable.agreement_id,
          userId,
        );
      } else {
        // B7-2 · Tope de correcciones: evita un ciclo "observado → re-remitir →
        // observado" sin avance. Se cuenta dentro de la transacción para que
        // dos observaciones concurrentes no superen el límite.
        const observationCount = await tx.deliverable_observations.count({
          where: { deliverable_id: deliverable.id },
        });
        if (observationCount >= MAX_DELIVERABLE_OBSERVATIONS) {
          throw new BadRequestException(
            `Se alcanzó el máximo de ${MAX_DELIVERABLE_OBSERVATIONS} observaciones para este entregable. Debe registrarlo o concluir el seguimiento.`,
          );
        }

        const guard = await tx.deliverables.updateMany({
          where: { id: deliverable.id, status: deliverable.status },
          data: { status: 'OBSERVADO', updated_at: now },
        });
        if (guard.count === 0) {
          throw new ConflictException(
            'El entregable ya fue modificado de forma concurrente.',
          );
        }

        // Al observar la solicitud (SOLICITADO / ACEPTADO), se retira el oficio
        // de solicitud observado para que no siga apareciendo hasta que se
        // cargue o genere uno corregido.
        if (deliverable.status !== 'RECIBIDO') {
          const prevSalida = await tx.documents.findMany({
            where: { deliverable_id: deliverable.id, direction: 'SALIDA' },
            select: { id: true, file_path: true },
          });
          if (prevSalida.length > 0) {
            observedSalidaPaths = prevSalida
              .map((d) => d.file_path)
              .filter(Boolean);
            await tx.documents.deleteMany({
              where: { id: { in: prevSalida.map((d) => d.id) } },
            });
          }
        }

        await tx.deliverable_observations.create({
          data: {
            deliverable_id: deliverable.id,
            comment: observations!.trim(),
            created_by_id: userId ? BigInt(userId) : null,
            created_at: now,
          },
        });

        await this.logEvent(
          tx,
          deliverable.agreement_id,
          'CORRECCION_SOLICITADA',
          `OCRI observó "${deliverable.title}" y solicitó correcciones a los responsables.`,
          userId,
          { observations: observations!.trim() },
        );
      }

      const fresh = await tx.deliverables.findUniqueOrThrow({
        where: { id: deliverable.id },
        include: { observations: { orderBy: { created_at: 'desc' } } },
      });
      return { ...fresh, monitoring_concluded: monitoringConcluded };
    });

    for (const relPath of observedSalidaPaths) {
      try {
        await this.storage.removeRel(relPath);
      } catch {
        // best-effort cleanup en S3
      }
    }

    return serializeBigInt(result);
  }

  // ─── E3 · Eliminar informe (semestral o final) ─────────────────────────────

  async deleteDeliverable(deliverableId: number, userId?: number) {
    const deliverable = await this.prisma.deliverables.findUnique({
      where: { id: BigInt(deliverableId) },
      include: {
        agreements: { select: { id: true, process_status: true } },
        documents: { select: { id: true, file_path: true } },
      },
    });

    if (!deliverable) {
      throw new NotFoundException(`Entregable #${deliverableId} no encontrado`);
    }

    if (deliverable.type === 'PLAN_DE_TRABAJO') {
      throw new BadRequestException(
        'El Plan de Trabajo no puede eliminarse desde seguimiento.',
      );
    }

    if (deliverable.agreements.process_status !== 'EN_SEGUIMIENTO') {
      throw new BadRequestException(
        `Solo se pueden eliminar informes mientras el convenio está EN_SEGUIMIENTO. Estado actual: ${deliverable.agreements.process_status}`,
      );
    }

    if (deliverable.status === 'REGISTRADO') {
      throw new BadRequestException(
        'No se puede eliminar un informe que ya fue aprobado y registrado.',
      );
    }

    const filePaths = deliverable.documents
      .map((d) => d.file_path)
      .filter(Boolean);

    await this.prisma.$transaction(async (tx) => {
      const deleted = await tx.deliverables.deleteMany({
        where: {
          id: deliverable.id,
          status: { not: 'REGISTRADO' },
        },
      });
      if (deleted.count === 0) {
        throw new BadRequestException(
          'No se puede eliminar un informe que ya fue aprobado y registrado.',
        );
      }

      await this.logEvent(
        tx,
        deliverable.agreement_id,
        'INFORME_ELIMINADO',
        `OCRI eliminó el entregable "${deliverable.title}".`,
        userId,
        {
          deliverable_id: Number(deliverable.id),
          deliverable_type: deliverable.type,
        },
      );
    });

    for (const relPath of filePaths) {
      try {
        await this.storage.removeRel(relPath);
      } catch {
        // best-effort cleanup en S3
      }
    }

    return serializeBigInt({ deleted: true, id: deliverableId });
  }

  // ─── E3 · Conclusión manual del seguimiento ────────────────────────────────

  async completeMonitoring(agreementId: number, userId?: number) {
    const agreement = await this.getAgreementOrThrow(agreementId);

    if (agreement.process_status !== 'EN_SEGUIMIENTO') {
      throw new BadRequestException(
        `La conclusión del seguimiento se realiza desde EN_SEGUIMIENTO. Estado actual: ${agreement.process_status}`,
      );
    }

    const concluded = await this.prisma.$transaction(async (tx) => {
      return this.concludeIfComplete(tx, BigInt(agreementId), userId, {
        throwIfNotReady: true,
      });
    });

    return serializeBigInt({
      agreement_id: agreementId,
      monitoring_concluded: concluded,
    });
  }

  // ─── Consulta ──────────────────────────────────────────────────────────────

  /** Localiza el Plan de Trabajo del convenio (para su remisión). */
  async getWorkPlanDeliverable(agreementId: number) {
    await this.getAgreementOrThrow(agreementId);

    const deliverable = await this.prisma.deliverables.findFirst({
      where: { agreement_id: BigInt(agreementId), type: 'PLAN_DE_TRABAJO' },
      orderBy: { requested_at: 'desc' },
    });

    if (!deliverable) {
      throw new BadRequestException(
        'No existe una solicitud de Plan de Trabajo. Solicítelo primero a los responsables.',
      );
    }

    return serializeBigInt(deliverable);
  }

  async getDeliverables(agreementId: number, role?: string) {
    const agreement = await this.getAgreementOrThrow(agreementId);

    // El rol restringido solo accede a convenios formalizados.
    this.assertReadableByRole(agreement.process_status, role);

    const deliverables = await this.prisma.deliverables.findMany({
      where: { agreement_id: BigInt(agreementId) },
      include: {
        observations: { orderBy: { created_at: 'desc' } },
        documents: { orderBy: { created_at: 'desc' } },
      },
      orderBy: [{ type: 'asc' }, { requested_at: 'asc' }],
    });

    const restricted = isRestrictedRole(role);
    // No se expone la ruta interna del storage; la descarga va por docId.
    // Al rol `viewer` se le ocultan observaciones internas de revisión y oficios SALIDA.
    const sanitized = deliverables.map((deliverable) => ({
      ...deliverable,
      observations: restricted ? [] : deliverable.observations,
      documents: stripDocumentFilePaths(
        restricted
          ? deliverable.documents.filter((doc) => doc.direction === 'ENTRADA')
          : deliverable.documents,
      ),
    }));

    return serializeBigInt(sanitized);
  }
}
