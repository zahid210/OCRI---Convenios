import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { extname } from 'path';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AppConfigService } from '../app-config/app-config.service';
import {
  REQUIRED_DOCS_TO_SEND_TO_RECTORADO,
  serializeBigInt,
  STATUS_STAGE,
  toUtcCalendarNoon,
  toUtcDateOnly,
  utcToday,
  validateTransition,
} from '../common/process.constants';
import {
  UploadFile,
  DOC_TYPE_EXTENSIONS,
  adendaOpinionDir,
  agreementDir,
  currentLimaYear,
  matchTempProposalPrefix,
  normalizeAgreementCode,
  normalizeUploadName,
  opinionDir,
  proposalDir,
  storePath,
  storeUploadedDocument,
} from '../common/uploads.config';
import {
  PdfMergerService,
  normalizeOficioNumber,
} from '../common/pdf-merger.service';
import {
  S3_MAX_CONCURRENCY,
  StorageService,
  runWithConcurrency,
} from '../common/storage/storage.service';
import {
  buildOficioHeaderHtml,
  buildOficioRectoradoReferencia,
  buildOficioSignatureHtml,
  escapeHtml,
} from './oficio-html';
import {
  isRestrictedRole,
  isVisibleToRestricted,
  sanitizeEventForViewer,
  VIEWER_ALLOWED_DOC_CODES,
  VIEWER_ALLOWED_EVENT_TYPES,
} from '../common/visibility';
import {
  stripDocumentFilePaths,
  stripDocumentFilePath,
} from '../common/document-view';

interface ActorEventOptions {
  actorUserId?: number;
  fromValue?: string;
  toValue?: string;
  opinionRequestId?: bigint;
  metadata?: Record<string, unknown>;
}

/** Tipos de documento estrictamente únicos por convenio al reemplazar. */
const SINGLETON_REPLACEABLE_DOC_TYPES = new Set([
  'DICTAMEN',
  'PROPUESTA_CONVENIO',
  'INFORME_TECNICO_OCRI',
  'CONVENIO_FIRMADO',
  'PUBLICACION',
  'NOTIFICACION_RECHAZO',
]);

const GENERATED_DOC_TYPES = new Set([
  'EXPEDIENTE_TECNICO',
  'OFICIO_RESPUESTA_RECTORADO',
  'OFICIO_SOLICITUD_OPINION',
  'OFICIO_RESPUESTA_OPINION',
]);

@Injectable()
export class ProcessService {
  private readonly logger = new Logger(ProcessService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly pdfMerger: PdfMergerService,
    private readonly storage: StorageService,
  ) {}

  private async logEvent(
    agreementId: bigint,
    eventType: string,
    description: string,
    opts: ActorEventOptions = {},
    stage?: string,
    tx?: Prisma.TransactionClient,
  ) {
    // Dentro de una transacción interactiva SIEMPRE se usa el cliente de la
    // transacción: usar el cliente padre abre otra conexión del pool y puede
    // agotarlo bajo carga (causa de los P2028 "expired transaction").
    const client = tx ?? this.prisma;
    return client.process_events.create({
      data: {
        agreement_id: agreementId,
        event_type: eventType,
        description: description ? description.slice(0, 500) : null,
        actor_user_id: opts.actorUserId ? BigInt(opts.actorUserId) : null,
        from_value: opts.fromValue ?? null,
        to_value: opts.toValue ?? null,
        opinion_request_id: opts.opinionRequestId ?? null,
        stage: (stage ?? undefined) as never,
        ...(opts.metadata ? { metadata: opts.metadata as never } : {}),
        occurred_at: new Date(),
      },
    });
  }

  private async getAgreementOrThrow(agreementId: number) {
    const agreement = await this.prisma.agreements.findUnique({
      where: { id: BigInt(agreementId) },
    });
    if (!agreement) {
      throw new NotFoundException('Convenio no encontrado');
    }
    return agreement;
  }

  /**
   * Restringe el acceso de lectura del rol `viewer` a convenios formalizados.
   * Responde 404 (no 403) para no revelar la existencia de propuestas ni de
   * trámites internos.
   */
  private async assertReadableByRole(
    agreementId: number,
    role?: string,
  ): Promise<void> {
    if (!isRestrictedRole(role)) return;
    const agreement = await this.prisma.agreements.findUnique({
      where: { id: BigInt(agreementId) },
      select: { process_status: true },
    });
    if (!agreement || !isVisibleToRestricted(agreement.process_status)) {
      throw new NotFoundException('Convenio no encontrado');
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

  /** Aplica una transición de estado validada y registra el evento de auditoría. */
  private async applyTransition(
    tx: Prisma.TransactionClient,
    agreementId: bigint,
    nextStatus: string,
    eventType: string,
    description: string,
    opts: ActorEventOptions & {
      extraData?: Record<string, unknown>;
      strict?: boolean;
      knownCurrentStatus?: string;
    } = {},
  ) {
    const currentStatus =
      opts.knownCurrentStatus ??
      (
        await tx.agreements.findUnique({
          where: { id: agreementId },
          select: { process_status: true },
        })
      )?.process_status ??
      'DESCONOCIDO';

    if (currentStatus === nextStatus) {
      if (opts.strict) {
        throw new ConflictException(
          `El trámite ya se encuentra en estado ${nextStatus}.`,
        );
      }
      return;
    }

    validateTransition(currentStatus, nextStatus);

    const updateData = {
      process_status: nextStatus as never,
      stage: (STATUS_STAGE[nextStatus] ?? undefined) as never,
      updated_at: new Date(),
      ...(opts.extraData ?? {}),
    };

    if (typeof tx.agreements.updateMany === 'function') {
      const updated = await tx.agreements.updateMany({
        where: { id: agreementId, process_status: currentStatus as never },
        data: updateData,
      });
      if (updated.count === 0) {
        throw new ConflictException(
          'El estado del trámite cambió de forma concurrente. Recargue e intente nuevamente.',
        );
      }
    } else {
      await tx.agreements.update({
        where: { id: agreementId },
        data: updateData,
      });
    }

    await this.logEvent(
      agreementId,
      eventType,
      description,
      {
        actorUserId: opts.actorUserId,
        fromValue: currentStatus === 'DESCONOCIDO' ? undefined : currentStatus,
        toValue: nextStatus,
        metadata: opts.metadata,
      },
      STATUS_STAGE[nextStatus],
      tx,
    );
  }

  /**
   * Avanza el proceso a OPINIONES_COMPLETAS cuando todas las solicitudes de
   * opinión se encuentran VALIDADAS. Se ejecuta dentro de la transacción del
   * llamador y es un no-op si ya está en ese estado o si no existen solicitudes.
   */
  private async advanceToOpinionesCompletas(
    tx: Prisma.TransactionClient,
    agreementId: bigint,
    description: string,
    actorUserId?: number,
  ) {
    const allRequests = await tx.opinion_requests.findMany({
      where: {
        agreement_id: agreementId,
        stage: 'ETAPA_1_PROPUESTA',
        adenda_id: null,
      },
      select: { status: true, response_date: true },
    });

    const allValidated =
      allRequests.length > 0 &&
      allRequests.every(
        (r) => r.status === 'VALIDADA' && r.response_date !== null,
      );

    const currentStatus = await tx.agreements.findUnique({
      where: { id: agreementId },
      select: { process_status: true },
    });

    if (
      allValidated &&
      currentStatus?.process_status === 'OPINIONES_EN_CURSO'
    ) {
      await this.applyTransition(
        tx,
        agreementId,
        'OPINIONES_COMPLETAS',
        'OPINIONES_COMPLETAS',
        description,
        { actorUserId, knownCurrentStatus: currentStatus.process_status },
      );
    }
  }

  /**
   * Verifica que existan solicitudes de opinión y que todas estén VALIDADAS.
   * `action` completa el mensaje de error, p. ej. "generar el expediente".
   */
  private async assertOpinionsResolved(agreementId: number, action: string) {
    const opinionRequests = await this.prisma.opinion_requests.findMany({
      where: {
        agreement_id: BigInt(agreementId),
        stage: 'ETAPA_1_PROPUESTA',
        adenda_id: null,
      },
    });

    if (opinionRequests.length === 0) {
      throw new BadRequestException(
        'No hay solicitudes de opinión generadas para este trámite.',
      );
    }

    const notValidated = opinionRequests.filter(
      (r) => r.status !== 'VALIDADA' || r.response_date === null,
    );

    if (notValidated.length > 0) {
      throw new BadRequestException(
        `Hay ${notValidated.length} opinión(es) sin validar o sin respuesta adjunta. No se puede ${action}.`,
      );
    }

    return opinionRequests;
  }

  /** Códigos de tipo de documento ya cargados en el convenio. */
  private async getUploadedDocumentCodes(agreementId: number) {
    const documents = await this.prisma.documents.findMany({
      where: { agreement_id: BigInt(agreementId) },
      include: { document_types: { select: { code: true } } },
    });

    return new Set(
      documents
        .map((d) => d.document_types?.code)
        .filter((code): code is string => Boolean(code)),
    );
  }

  /** Exige que todos los códigos requeridos estén entre los documentos cargados. */
  private assertRequiredDocuments(
    uploadedCodes: Set<string>,
    required: readonly string[],
    message: string,
  ) {
    const missing = required.filter((code) => !uploadedCodes.has(code));
    if (missing.length > 0) {
      throw new BadRequestException(`${message}: ${missing.join(', ')}`);
    }
  }

  /**
   * Documentos que produce el sistema y que NO deben reemplazarse por archivo:
   * se regeneran para mantener sincronizados sus datos (fechas, número de
   * oficio, merge del expediente). Los oficios de opinión se corrigen desde su
   * solicitud ("Cambiar Oficio").
   */
  private isGeneratedDocument(code: string | null | undefined): boolean {
    return (
      code === 'EXPEDIENTE_TECNICO' ||
      code === 'OFICIO_RESPUESTA_RECTORADO' ||
      code === 'OFICIO_SOLICITUD_OPINION' ||
      code === 'OFICIO_RESPUESTA_OPINION'
    );
  }

  /**
   * Sube el archivo a OBS ANTES de abrir la transacción y la ejecuta. Si la
   * transacción falla, purga el objeto subido (best-effort) para no dejar
   * huérfanos; si tiene éxito, queda referenciado por la fila creada. Así no se
   * mantienen bloqueos de BD durante el I/O de red contra el bucket.
   */
  private async withStoredFile<T>(
    file: UploadFile | undefined,
    agreement: {
      id?: bigint | number | null;
      tramite_code: string | null;
      created_at: Date | string | null;
    },
    work: (
      tx: Prisma.TransactionClient,
      relPath: string | undefined,
    ) => Promise<T>,
    options?: {
      maxWait?: number;
      timeout?: number;
      customDir?: string;
      ignorePaths?: Iterable<string | null | undefined>;
    },
  ): Promise<T> {
    const relPath = file
      ? await storeUploadedDocument(
          this.storage,
          file,
          agreement.tramite_code,
          agreement.created_at,
          {
            ...(options?.customDir ? { customDir: options.customDir } : {}),
            ...(options?.ignorePaths
              ? { ignorePaths: options.ignorePaths }
              : {}),
            ...(agreement.id != null ? { agreementId: agreement.id } : {}),
          },
        )
      : undefined;
    try {
      const txOpts =
        options?.maxWait !== undefined || options?.timeout !== undefined
          ? { maxWait: options.maxWait, timeout: options.timeout }
          : undefined;
      return await this.prisma.$transaction((tx) => work(tx, relPath), txOpts);
    } catch (err) {
      if (relPath) {
        try {
          await this.storage.removeRel(relPath);
        } catch {
          // best-effort: si el borrado falla queda un objeto huérfano.
        }
      }
      throw err as Error;
    }
  }

  /**
   * Registra como documento (dentro de la transacción del llamador) un archivo
   * que el llamador YA subió a OBS con `withStoredFile`. Centraliza el alta de
   * documentos usada por los distintos pasos del flujo.
   */
  private async persistUploadedDocument(
    tx: Prisma.TransactionClient,
    file: UploadFile,
    relPath: string,
    opts: {
      agreementId: bigint;
      code: string;
      name?: string;
      fallbackName?: string;
      direction: string;
      stage: string;
      userId?: number;
      now: Date;
      opinionRequestId?: bigint;
      adendaId?: bigint;
    },
  ) {
    const docType = await tx.document_types.findUnique({
      where: { code: opts.code },
    });

    const originalName = normalizeUploadName(file.originalname);

    await tx.documents.create({
      data: {
        agreements: { connect: { id: opts.agreementId } },
        ...(opts.opinionRequestId != null
          ? { opinion_requests: { connect: { id: opts.opinionRequestId } } }
          : {}),
        ...(opts.adendaId != null
          ? { adendas: { connect: { id: opts.adendaId } } }
          : {}),
        name: opts.name ?? docType?.name ?? opts.fallbackName ?? opts.code,
        file_path: relPath,
        original_name: originalName,
        extension: originalName.split('.').pop()?.slice(0, 10) ?? 'pdf',
        document_types: docType ? { connect: { id: docType.id } } : undefined,
        direction: opts.direction as never,
        stage: opts.stage as never,
        uploaded_by:
          opts.userId != null
            ? { connect: { id: BigInt(opts.userId) } }
            : undefined,
        created_at: opts.now,
        updated_at: opts.now,
      },
    });
  }

  // ─── Estado del proceso ─────────────────────────────────────────────────────

  async getProcessStatus(agreementId: number, role?: string) {
    const agreement = await this.prisma.agreements.findUnique({
      where: { id: BigInt(agreementId) },
      select: {
        id: true,
        title: true,
        name: true,
        tramite_code: true,
        resolution_number: true,
        applicant_name: true,
        applicant_email: true,
        applicant_unit: true,
        process_status: true,
        validity_status: true,
        stage: true,
        start_date: true,
        end_date: true,
        rectorate_decision: true,
        rectorate_decision_at: true,
        notified_solicitante_at: true,
        published_at: true,
        registered_at: true,
        monitoring_concluded_at: true,
        rectorate_oficio_number: true,
        responsables: {
          orderBy: [{ side: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            name: true,
            role: true,
            side: true,
            email: true,
            phone: true,
          },
        },
      },
    });

    if (!agreement) {
      throw new NotFoundException('Convenio no encontrado');
    }

    // El rol restringido solo accede a convenios formalizados, sin PII ni
    // documentación interna de Etapa 1.
    const restricted = isRestrictedRole(role);
    if (restricted && !isVisibleToRestricted(agreement.process_status)) {
      throw new NotFoundException('Convenio no encontrado');
    }

    const opinionRequests = restricted
      ? []
      : await this.prisma.opinion_requests.findMany({
          where: {
            agreement_id: BigInt(agreementId),
            stage: 'ETAPA_1_PROPUESTA',
            adenda_id: null,
          },
          include: { dependencias: { select: { code: true, name: true } } },
          orderBy: [{ response_date: 'asc' }, { created_at: 'asc' }],
        });

    const counts = {
      total: opinionRequests.length,
      pendientes: opinionRequests.filter((r) => r.status === 'GENERADA').length,
      enviadas: opinionRequests.filter((r) => r.status === 'ENVIADA').length,
      respondidas: opinionRequests.filter(
        (r) => r.status === 'RESPONDIDA' || Boolean(r.response_date),
      ).length,
      observadas: opinionRequests.filter((r) => r.status === 'OBSERVADA')
        .length,
      validadas: opinionRequests.filter(
        (r) => r.status === 'VALIDADA' && !r.response_date,
      ).length,
    };

    const dueDate = opinionRequests
      .filter(
        (r) =>
          r.due_at &&
          r.status !== 'CANCELADA' &&
          !(r.status === 'VALIDADA' && r.response_date !== null),
      )
      .reduce<Date | null>((earliest, r) => {
        const d = new Date(r.due_at!);
        return earliest === null || d < earliest ? d : earliest;
      }, null);

    const agreementIdBig = BigInt(agreementId);

    const [documents, events] = await Promise.all([
      this.prisma.documents.findMany({
        where: {
          agreement_id: agreementIdBig,
          ...(restricted
            ? {
                OR: [{ stage: null }, { stage: { not: 'ETAPA_1_PROPUESTA' } }],
                opinion_request_id: null,
                AND: [
                  {
                    OR: [
                      { adenda_id: null },
                      { adendas: { status: 'REGISTRADA' } },
                    ],
                  },
                  {
                    OR: [
                      { document_type_id: null },
                      {
                        document_types: {
                          code: { in: [...VIEWER_ALLOWED_DOC_CODES] },
                        },
                      },
                    ],
                  },
                ],
              }
            : {}),
        },
        include: {
          document_types: { select: { code: true, name: true } },
          opinion_requests: {
            select: {
              dependencias: { select: { code: true, name: true } },
            },
          },
        },
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.process_events.findMany({
        where: {
          agreement_id: agreementIdBig,
          ...(restricted
            ? {
                OR: [{ stage: null }, { stage: { not: 'ETAPA_1_PROPUESTA' } }],
                opinion_request_id: null,
                event_type: { in: [...VIEWER_ALLOWED_EVENT_TYPES] },
              }
            : {}),
        },
        orderBy: { occurred_at: 'desc' },
        take: 50,
      }),
    ]);

    const safeEvents = restricted
      ? events.map((ev) => sanitizeEventForViewer(ev))
      : events;

    const safeAgreement = restricted
      ? {
          ...agreement,
          applicant_name: null,
          applicant_email: null,
          applicant_unit: null,
          rectorate_oficio_number: null,
          observations: null,
          responsables: [],
        }
      : agreement;

    const [warningDays, defaultDays] = await Promise.all([
      this.appConfig.getWarningDays(),
      this.appConfig.getOpinionDefaultDays(),
    ]);

    return serializeBigInt({
      agreement: safeAgreement,
      opinion_requests: opinionRequests,
      counts,
      all_responded:
        counts.total > 0 &&
        opinionRequests.every(
          (r) => r.status === 'VALIDADA' && r.response_date !== null,
        ),
      due_date: dueDate,
      documents: stripDocumentFilePaths(documents),
      events: safeEvents,
      config: {
        warning_days: warningDays,
        default_days: defaultDays,
      },
    });
  }

  // ─── E1 · Generar solicitudes de opinión ────────────────────────────────────

  async generateOpinionRequests(
    agreementId: number,
    dependenciaIds: number[],
    options?: {
      defaultDays?: number;
      oficioNumber?: string;
      directedTo?: string;
    },
    userId?: number,
  ) {
    const agreement = await this.getAgreementOrThrow(agreementId);

    if (
      agreement.process_status !== 'RECEPCIONADA' &&
      agreement.process_status !== 'OPINIONES_EN_CURSO'
    ) {
      throw new BadRequestException(
        `Solo se pueden generar solicitudes de opinión cuando el trámite está RECEPCIONADA u OPINIONES_EN_CURSO. Estado actual: ${agreement.process_status}`,
      );
    }

    const dueDate = utcToday();
    const rawDefaultDays =
      options?.defaultDays ?? (await this.appConfig.getOpinionDefaultDays());
    // Defensa en profundidad: el DTO ya acota 1–365, pero el valor puede venir
    // de la configuración y debe quedar en un rango sano.
    const defaultDays = Math.min(Math.max(Number(rawDefaultDays) || 0, 1), 365);
    dueDate.setUTCDate(dueDate.getUTCDate() + defaultDays);

    const uniqueDepIds = [...new Set(dependenciaIds)];
    if (uniqueDepIds.length === 0) {
      throw new BadRequestException(
        'Debe seleccionar al menos una dependencia.',
      );
    }

    const foundDeps = await this.prisma.dependencias.findMany({
      where: { id: { in: uniqueDepIds.map((id) => BigInt(id)) } },
      select: { id: true },
    });
    if (foundDeps.length !== uniqueDepIds.length) {
      throw new BadRequestException(
        'Una o más dependencias seleccionadas no existen.',
      );
    }

    const created = await this.prisma
      .$transaction(
        async (tx) => {
          const existing = await tx.opinion_requests.findMany({
            where: {
              agreement_id: BigInt(agreementId),
              dependencia_id: { in: uniqueDepIds.map((id) => BigInt(id)) },
              stage: 'ETAPA_1_PROPUESTA',
              adenda_id: null,
            },
            select: { id: true },
          });

          if (existing.length > 0) {
            throw new BadRequestException(
              'Ya existen solicitudes de opinión para algunas de las dependencias seleccionadas.',
            );
          }

          const requests: Array<{ id: bigint }> = [];
          for (const depId of uniqueDepIds) {
            const r = await tx.opinion_requests.create({
              data: {
                agreement_id: BigInt(agreementId),
                dependencia_id: BigInt(depId),
                stage: 'ETAPA_1_PROPUESTA',
                status: 'GENERADA',
                oficio_number: options?.oficioNumber ?? null,
                directed_to: options?.directedTo ?? null,
                due_at: dueDate,
                created_at: new Date(),
                updated_at: new Date(),
              },
            });
            requests.push({ id: r.id });
          }

          if (agreement.process_status === 'RECEPCIONADA') {
            await this.applyTransition(
              tx,
              BigInt(agreementId),
              'OPINIONES_EN_CURSO',
              'SOLICITUDES_GENERADAS',
              `OCRI generó ${uniqueDepIds.length} solicitud(es) de opinión para las dependencias involucradas.`,
              { actorUserId: userId },
            );
          }

          return requests;
        },
        { maxWait: 10000, timeout: 30000 },
      )
      .catch((error) => {
        // Carrera simultánea: otra petición ya generó una solicitud para la misma
        // (agreement, dependencia, etapa). El check previo es best-effort.
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          throw new ConflictException(
            'Ya existe una solicitud de opinión para una de las dependencias seleccionadas.',
          );
        }
        throw error;
      });

    return serializeBigInt(created);
  }

  // ─── E1 · Enviar solicitud de opinión ───────────────────────────────────────

  async sendOpinionRequest(
    opinionRequestId: number,
    dto: {
      sent_via?: string;
      adesa_number?: string;
      oficio_number?: string;
      directed_to?: string;
    },
    userId?: number,
  ) {
    const request = await this.prisma.opinion_requests.findUnique({
      where: { id: BigInt(opinionRequestId) },
      include: {
        agreements: true,
        adendas: { select: { status: true } },
      },
    });

    if (!request) {
      throw new NotFoundException(
        `Solicitud de opinión #${opinionRequestId} no encontrada`,
      );
    }

    if (
      request.adenda_id != null &&
      request.adendas?.status !== 'EN_OPINIONES'
    ) {
      throw new BadRequestException(
        `La adenda asociada ya está ${request.adendas?.status ?? 'cerrada'} y no admite cambios.`,
      );
    }

    if (request.status !== 'GENERADA') {
      throw new BadRequestException(
        `La solicitud debe estar GENERADA para enviarse. Estado actual: ${request.status}`,
      );
    }

    const oficioCount = await this.prisma.documents.count({
      where: {
        opinion_request_id: BigInt(opinionRequestId),
        document_types: { code: 'OFICIO_SOLICITUD_OPINION' },
      },
    });
    if (oficioCount === 0) {
      throw new BadRequestException(
        'Debe generar o cargar el oficio de solicitud antes de marcarlo como enviado.',
      );
    }

    const updated = await this.prisma.$transaction(
      async (tx) => {
        // Update condicional por estado: evita que dos envíos concurrentes
        // sobre la misma solicitud avancen ambos (guard de integridad).
        const updated = await tx.opinion_requests.updateMany({
          where: { id: BigInt(opinionRequestId), status: 'GENERADA' },
          data: {
            status: 'ENVIADA',
            sent_via: dto.sent_via ?? null,
            adesa_number: dto.adesa_number ?? null,
            oficio_number: dto.oficio_number ?? request.oficio_number,
            directed_to: dto.directed_to ?? request.directed_to,
            sent_at: new Date(),
            updated_at: new Date(),
          },
        });

        if (updated.count === 0) {
          throw new ConflictException(
            'La solicitud ya no está en estado GENERADA y no puede enviarse nuevamente.',
          );
        }

        const result = await tx.opinion_requests.findUniqueOrThrow({
          where: { id: BigInt(opinionRequestId) },
        });

        await this.logEvent(
          request.agreement_id,
          'SOLICITUD_ENVIADA',
          'Oficio de solicitud de opinión enviado a la dependencia.',
          {
            actorUserId: userId,
            fromValue: 'GENERADA',
            toValue: 'ENVIADA',
            opinionRequestId: BigInt(opinionRequestId),
            metadata: JSON.parse(
              JSON.stringify({ sent_via: dto.sent_via ?? null }),
            ) as Record<string, unknown>,
          },
          request.stage,
          tx,
        );

        if (request.agreements.process_status === 'RECEPCIONADA') {
          await this.applyTransition(
            tx,
            request.agreement_id,
            'OPINIONES_EN_CURSO',
            'OPINIONES_EN_CURSO',
            'El proceso pasó a opiniones en curso tras el primer envío.',
            { actorUserId: userId },
          );
        }

        return result;
      },
      { maxWait: 10000, timeout: 30000 },
    );

    return serializeBigInt(updated);
  }

  // ─── E1 · Registrar respuesta de la dependencia ─────────────────────────────

  async respondOpinionRequest(
    opinionRequestId: number,
    dto: {
      response_date?: string;
      observations?: string;
    },
    file?: UploadFile,
    userId?: number,
  ) {
    const request = await this.prisma.opinion_requests.findUnique({
      where: { id: BigInt(opinionRequestId) },
      include: {
        agreements: true,
        dependencias: { select: { name: true, code: true } },
        adendas: {
          select: { id: true, correlative: true, type: true, status: true },
        },
      },
    });

    if (!request) {
      throw new NotFoundException(
        `Solicitud de opinión #${opinionRequestId} no encontrada`,
      );
    }

    if (
      request.adenda_id != null &&
      request.adendas?.status !== 'EN_OPINIONES'
    ) {
      throw new BadRequestException(
        `La adenda asociada ya está ${request.adendas?.status ?? 'cerrada'} y no admite cambios.`,
      );
    }

    // Flujo estricto de 2 pasos: primero OCRI valida el oficio de solicitud
    // (ENVIADA -> VALIDADA con response_date = null) y recién entonces se
    // adjunta la respuesta (o se reemplaza una respuesta ya adjuntada).
    if (request.status !== 'VALIDADA') {
      throw new BadRequestException(
        `La solicitud debe estar VALIDADA antes de adjuntar o actualizar la respuesta. Estado actual: ${request.status}`,
      );
    }

    const isCorrection = request.response_date !== null;

    if (!file) {
      throw new BadRequestException(
        'Debe adjuntar el archivo de respuesta de la dependencia.',
      );
    }

    const ext = extname(normalizeUploadName(file.originalname)).toLowerCase();
    if (ext !== '.pdf') {
      throw new BadRequestException(
        `La respuesta de opinión debe adjuntarse en formato .pdf para integrarse al expediente técnico. Archivo recibido: ${ext || '(sin extensión)'}`,
      );
    }

    let previousResponseDocs: Array<{ id: bigint; file_path: string }> = [];

    const depCode =
      request.dependencias?.code?.trim() ||
      request.dependencias?.name?.trim() ||
      'DEP';
    const targetOpinionDir = request.adendas
      ? adendaOpinionDir(
          request.agreements.tramite_code,
          request.agreements.created_at,
          request.adendas.correlative,
          depCode,
          request.agreement_id,
        )
      : opinionDir(
          request.agreements.tramite_code,
          request.agreements.created_at,
          depCode,
          request.agreement_id,
        );

    let uploadedRelPath: string | undefined;
    const updated = await this.withStoredFile(
      file,
      request.agreements,
      async (tx, relPath) => {
        uploadedRelPath = relPath;
        // Guarda de integridad: solo se registra una respuesta sobre una
        // solicitud realmente en curso. No se permite reanimar una CANCELADA ni
        // responder un oficio que nunca se envió (GENERADA). El guard por estado
        // evita además que dos respuestas concurrentes avancen ambas.
        if (isCorrection) {
          previousResponseDocs = await tx.documents.findMany({
            where: {
              opinion_request_id: BigInt(opinionRequestId),
              document_types: { code: 'OFICIO_RESPUESTA_OPINION' },
            },
            select: { id: true, file_path: true },
          });
        }

        const updated = await tx.opinion_requests.updateMany({
          where: {
            id: BigInt(opinionRequestId),
            status: 'VALIDADA',
          },
          data: {
            status: 'VALIDADA',
            response_date: dto.response_date
              ? toUtcDateOnly(dto.response_date)
              : isCorrection
                ? (request.response_date ?? utcToday())
                : utcToday(),
            observations: dto.observations ?? null,
            validated_at: new Date(),
            updated_at: new Date(),
          },
        });

        if (updated.count === 0) {
          throw new ConflictException(
            `La solicitud no admite una respuesta en su estado actual (${request.status}).`,
          );
        }

        const result = await tx.opinion_requests.findUniqueOrThrow({
          where: { id: BigInt(opinionRequestId) },
        });

        if (previousResponseDocs.length > 0) {
          await tx.documents.deleteMany({
            where: { id: { in: previousResponseDocs.map((d) => d.id) } },
          });
        }

        if (file && relPath) {
          await this.persistUploadedDocument(tx, file, relPath, {
            agreementId: request.agreement_id,
            code: 'OFICIO_RESPUESTA_OPINION',
            name: request.adendas
              ? `Opinión Adenda N° ${String(request.adendas.correlative).padStart(2, '0')} - ${request.dependencias?.name ?? 'Dependencia'}`
              : `Opinión - ${request.dependencias?.name ?? 'Dependencia'}`,
            direction: 'ENTRADA',
            stage: request.stage,
            userId,
            now: new Date(),
            opinionRequestId: BigInt(opinionRequestId),
            adendaId: request.adenda_id ?? undefined,
          });
        }

        await this.logEvent(
          request.agreement_id,
          request.status === 'RESPONDIDA'
            ? 'RESPUESTA_REEMPLAZADA'
            : isCorrection
              ? 'RESPUESTA_CORREGIDA'
              : 'RESPUESTA_REGISTRADA',
          request.status === 'RESPONDIDA'
            ? `Respuesta de ${request.dependencias?.name ?? 'la dependencia'} reemplazada (corrección).`
            : isCorrection
              ? `La dependencia ${request.dependencias?.name ?? ''} adjuntó la corrección de su opinión.`.trim()
              : `Respuesta/opinión recibida de ${request.dependencias?.name ?? 'la dependencia'}.`,
          {
            actorUserId: userId,
            fromValue: request.status,
            toValue: 'VALIDADA',
            opinionRequestId: BigInt(opinionRequestId),
          },
          request.stage,
          tx,
        );

        // Las opiniones de Etapa 1 completan OPINIONES_COMPLETAS al validarse;
        // las opiniones de adenda (Etapa 3) no alteran el estado de Etapa 1.
        if (request.stage !== 'ETAPA_3_SEGUIMIENTO' && !request.adenda_id) {
          await this.advanceToOpinionesCompletas(
            tx,
            request.agreement_id,
            'Todas las opiniones fueron recibidas. OCRI coordina y recopila la información para elaborar el expediente técnico.',
            userId,
          );
        }

        return result;
      },
      {
        maxWait: 10000,
        timeout: 30000,
        customDir: targetOpinionDir,
      },
    );

    // Purga las respuestas reemplazadas en OBS, después del commit.
    for (const doc of previousResponseDocs) {
      if (doc.file_path && doc.file_path !== uploadedRelPath) {
        try {
          await this.storage.removeRel(doc.file_path);
        } catch (e) {
          const err = e as NodeJS.ErrnoException;
          if (err.code !== 'ENOENT') {
            this.logger.warn(
              `No se pudo eliminar la respuesta anterior: ${doc.file_path} — ${err.message}`,
            );
          }
        }
      }
    }

    return serializeBigInt(updated);
  }

  // ─── E1 · Validar / observar opinión ────────────────────────────────────────

  async validateOpinionRequest(
    opinionRequestId: number,
    dto: {
      valid: boolean;
      observations?: string;
    },
    userId?: number,
  ) {
    const request = await this.prisma.opinion_requests.findUnique({
      where: { id: BigInt(opinionRequestId) },
      include: {
        dependencias: { select: { name: true } },
        adendas: { select: { status: true } },
      },
    });

    if (!request) {
      throw new NotFoundException(
        `Solicitud de opinión #${opinionRequestId} no encontrada`,
      );
    }

    if (
      request.adenda_id != null &&
      request.adendas?.status !== 'EN_OPINIONES'
    ) {
      throw new BadRequestException(
        `La adenda asociada ya está ${request.adendas?.status ?? 'cerrada'} y no admite cambios.`,
      );
    }

    if (request.status !== 'ENVIADA') {
      throw new BadRequestException(
        `Solo se puede validar u observar una solicitud en estado ENVIADA. Estado actual: ${request.status}`,
      );
    }

    const oficioCount = await this.prisma.documents.count({
      where: {
        opinion_request_id: BigInt(opinionRequestId),
        document_types: { code: 'OFICIO_SOLICITUD_OPINION' },
      },
    });
    if (oficioCount === 0) {
      throw new BadRequestException(
        'Debe generar o cargar el oficio de solicitud antes de validar u observar.',
      );
    }

    if (!dto.valid && !dto.observations?.trim()) {
      throw new BadRequestException(
        'Debe indicar las observaciones al marcar la opinión como observada.',
      );
    }

    const newStatus = dto.valid ? 'VALIDADA' : 'OBSERVADA';

    const updated = await this.prisma.$transaction(
      async (tx) => {
        const updated = await tx.opinion_requests.updateMany({
          where: {
            id: BigInt(opinionRequestId),
            status: request.status,
          },
          data: {
            status: newStatus,
            observations: dto.valid
              ? request.observations
              : (dto.observations ?? request.observations),
            validated_at: dto.valid ? new Date() : null,
            updated_at: new Date(),
          },
        });

        if (updated.count === 0) {
          throw new ConflictException(
            `La solicitud ya no está en estado ${request.status} y no puede actualizarse nuevamente.`,
          );
        }

        const result = await tx.opinion_requests.findUniqueOrThrow({
          where: { id: BigInt(opinionRequestId) },
        });

        await this.logEvent(
          request.agreement_id,
          dto.valid ? 'OPINION_VALIDADA' : 'OPINION_OBSERVADA',
          `Opinión de ${request.dependencias?.name ?? 'la dependencia'} ${
            dto.valid
              ? 'validada por OCRI.'
              : 'observada: requiere atención de la dependencia.'
          }`,
          {
            actorUserId: userId,
            fromValue: request.status,
            toValue: newStatus,
            opinionRequestId: BigInt(opinionRequestId),
          },
          request.stage,
          tx,
        );

        // Al validar la última opinión pendiente de Etapa 1, el proceso pasa a
        // OPINIONES_COMPLETAS y se habilita el Expediente para Rectorado.
        if (
          dto.valid &&
          request.stage !== 'ETAPA_3_SEGUIMIENTO' &&
          !request.adenda_id
        ) {
          await this.advanceToOpinionesCompletas(
            tx,
            request.agreement_id,
            'Todas las opiniones fueron validadas. OCRI coordina la elaboración del expediente técnico.',
            userId,
          );
        }

        return result;
      },
      { maxWait: 10000, timeout: 30000 },
    );

    return serializeBigInt(updated);
  }

  // ─── E1 · Eliminar solicitud aún no enviada ─────────────────────────────────

  async deleteOpinionRequest(opinionRequestId: number, userId?: number) {
    const request = await this.prisma.opinion_requests.findUnique({
      where: { id: BigInt(opinionRequestId) },
      include: {
        documents: { select: { id: true, file_path: true } },
        adendas: { select: { status: true } },
      },
    });

    if (!request) {
      throw new NotFoundException(
        `Solicitud de opinión #${opinionRequestId} no encontrada`,
      );
    }

    if (
      request.adenda_id != null &&
      request.adendas?.status !== 'EN_OPINIONES'
    ) {
      throw new BadRequestException(
        `La adenda asociada ya está ${request.adendas?.status ?? 'cerrada'} y no admite cambios.`,
      );
    }

    if (request.status !== 'GENERADA') {
      throw new BadRequestException(
        'Solo se puede eliminar una solicitud que aún no ha sido enviada.',
      );
    }

    // Primero se borra la solicitud (y sus documentos por cascada) y solo
    // después del commit se purgan los objetos en OBS: si el borrado en BD
    // falla, no se pierden archivos de una fila que sigue existiendo.
    let docsToPurge: Array<{ file_path: string }> = [];
    await this.prisma.$transaction(
      async (tx) => {
        await this.lockAgreementRow(tx, request.agreement_id);

        docsToPurge = await tx.documents.findMany({
          where: { opinion_request_id: BigInt(opinionRequestId) },
          select: { file_path: true },
        });

        const deleted = await tx.opinion_requests.deleteMany({
          where: { id: BigInt(opinionRequestId), status: 'GENERADA' },
        });
        if (deleted.count === 0) {
          throw new ConflictException(
            'La solicitud ya fue enviada, cancelada o eliminada de forma concurrente.',
          );
        }

        await this.logEvent(
          request.agreement_id,
          'SOLICITUD_ELIMINADA',
          'Solicitud de opinión eliminada antes de su envío.',
          { actorUserId: userId },
          request.stage,
          tx,
        );

        if (request.stage !== 'ETAPA_3_SEGUIMIENTO' && !request.adenda_id) {
          const remaining = await tx.opinion_requests.findMany({
            where: {
              agreement_id: request.agreement_id,
              stage: 'ETAPA_1_PROPUESTA',
              adenda_id: null,
            },
            select: { status: true },
          });

          if (remaining.length === 0) {
            const current = await tx.agreements.findUnique({
              where: { id: request.agreement_id },
              select: { process_status: true },
            });
            if (current?.process_status === 'OPINIONES_EN_CURSO') {
              await tx.agreements.update({
                where: { id: request.agreement_id },
                data: {
                  process_status: 'RECEPCIONADA',
                  updated_at: new Date(),
                },
              });
            }
          } else {
            await this.advanceToOpinionesCompletas(
              tx,
              request.agreement_id,
              'Todas las solicitudes de opinión restantes se encuentran validadas.',
              userId,
            );
          }
        }
      },
      { maxWait: 10000, timeout: 30000 },
    );

    // Purga en OBS de los archivos generados para esta solicitud (oficios, etc.)
    // después del commit; best-effort.
    for (const doc of docsToPurge) {
      if (!doc.file_path) continue;
      try {
        await this.storage.removeRel(doc.file_path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          this.logger?.warn?.(
            `No se pudo eliminar el archivo ${doc.file_path} de la solicitud de opinión.`,
          );
        }
      }
    }

    return { message: 'Solicitud de opinión eliminada correctamente' };
  }

  // ─── E1 · Generar y adjuntar oficio de solicitud de opinión ────────────────

  /**
   * Construye el documento editable completo del oficio de solicitud de
   * opinión (membrete, epígrafe, fecha, número, destinatario, asunto, cuerpo,
   * despedida, firma y pie) precargado con los datos del trámite y de la
   * solicitud. Todo es editable en el frontend. Devuelve además el CSS de la
   * plantilla para que la vista previa sea idéntica al PDF que se genera.
   */
  async getOficioOpinionTemplate(opinionRequestId: number, role?: string) {
    const request = await this.prisma.opinion_requests.findUnique({
      where: { id: BigInt(opinionRequestId) },
      include: {
        dependencias: { select: { name: true, code: true } },
        agreements: { select: { title: true, tramite_code: true } },
        adendas: {
          select: { correlative: true, type: true, description: true },
        },
      },
    });

    if (!request) {
      throw new NotFoundException(
        `Solicitud de opinión #${opinionRequestId} no encontrada`,
      );
    }

    await this.assertReadableByRole(Number(request.agreement_id), role);

    const depName = escapeHtml(request.dependencias?.name ?? 'Dependencia');
    const title = escapeHtml(
      request.agreements?.title ?? 'convenio de cooperación interinstitucional',
    );
    const destinatario = escapeHtml(
      request.directed_to ??
        `Responsable de ${request.dependencias?.name ?? 'Dependencia'}`,
    );
    const oficio = escapeHtml(
      normalizeOficioNumber(request.oficio_number ?? undefined),
    );

    const fecha = new Date().toLocaleDateString('es-PE', {
      timeZone: 'America/Lima',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });

    const adendaTypeLabel: Record<string, string> = {
      ADENDA_PRORROGA: 'Prórroga de Vigencia',
      ADENDA_MODIFICACION: 'Modificación y Ampliación',
    };
    const adendaNum = request.adendas
      ? String(request.adendas.correlative).padStart(2, '0')
      : '';
    const adendaKind = request.adendas
      ? (adendaTypeLabel[request.adendas.type] ?? 'Adenda')
      : '';

    const asunto = request.adendas
      ? `OPINI&Oacute;N SOBRE ADENDA N&deg; ${adendaNum} (${escapeHtml(adendaKind.toUpperCase())}) DEL CONVENIO "${title}"`
      : `OPINI&Oacute;N SOBRE EL PROYECTO DE ACUERDO DE COOPERACI&Oacute;N "${title}"`;

    const bodyParagraph = request.adendas
      ? `<p>Luego de un atento y cordial saludo me dirijo a usted para comunicarle que, en el marco del seguimiento del convenio <strong>${title}</strong>, se viene tramitando la <strong>Adenda N&deg; ${adendaNum} (${escapeHtml(adendaKind)})</strong>${request.adendas.description ? ` con el objeto de: ${escapeHtml(request.adendas.description)}` : ''}; por lo que remito a su despacho la documentaci&oacute;n pertinente para que se sirva emitir su opini&oacute;n t&eacute;cnica y/o legal sobre la procedencia y factibilidad de suscribir dicha adenda.</p>`
      : `<p>Luego de un atento y cordial saludo me dirijo a usted para comunicarle que se ha recibido de Rectorado el
        <strong>${title}</strong> y habiendo tomado conocimiento y revisado el proyecto, remito a su despacho para que
        se sirva emitir su opini&oacute;n sobre la conveniencia y factibilidad de la firma del
        mencionado convenio.</p>`;

    const [assets, css, firmaSello] = await Promise.all([
      this.pdfMerger.getOficioOpinionAssets(),
      this.pdfMerger.getOficioOpinionTemplateCss(),
      this.pdfMerger.getOficioSignatureStamp(),
    ]);

    const html = `
      ${buildOficioHeaderHtml(assets)}
      <div class="doc-date">Huancayo, ${fecha}</div>
      <div class="doc-number">OFICIO N&deg; ${oficio}</div>
      <div class="addressee">
        <p><strong>${destinatario}</strong></p>
        <p class="role">${depName}</p>
        <p><br><u>Presente</u>.</p>
      </div>
      <div class="subject-line">
        <div class="subject-label">ASUNTO:</div>
        <div class="subject-content">${asunto}</div>
      </div>
      <div class="subject-line">
        <div class="subject-label">Referencia:</div>
        <div class="subject-content">&nbsp;</div>
      </div>
      <div class="body-text">
        ${bodyParagraph}
      </div>
      <div class="closing">
        Sin otro en particular, propicio la ocasi&oacute;n para expresarle las muestras de mi consideraci&oacute;n y estima personal.
      </div>
      <div class="signature-atentamente">Atentamente,</div>
      ${buildOficioSignatureHtml(firmaSello)}
      <div class="footer">
        c.c. Archivo
      </div>
    `;

    return { html, css };
  }

  /**
   * Devuelve el cuerpo editable precargado del oficio de envío del expediente
   * técnico a Rectorado (fin de E1). Reutiliza la misma plantilla, membrete,
   * CSS, logos y firma/sello que el oficio de opinión; solo cambian el
   * destinatario, el asunto y el cuerpo.
   */
  async getOficioRectoradoTemplate(agreementId: number, role?: string) {
    const agreement = await this.prisma.agreements.findUnique({
      where: { id: BigInt(agreementId) },
    });

    if (
      !agreement ||
      (isRestrictedRole(role) &&
        !isVisibleToRestricted(agreement.process_status))
    ) {
      throw new NotFoundException('Convenio no encontrado');
    }

    const title = escapeHtml(
      agreement.title ?? 'convenio de cooperación interinstitucional',
    );
    const destinatario = 'Rectorado';
    const tramiteCode = agreement.tramite_code ?? '';
    const oficioSeq =
      tramiteCode.split('-')[0] || String(agreementId).padStart(3, '0');
    const oficio = escapeHtml(
      normalizeOficioNumber(`${oficioSeq}-${currentLimaYear()}`),
    );

    const fecha = new Date().toLocaleDateString('es-PE', {
      timeZone: 'America/Lima',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });

    // Referencia: se listan los NOMBRES de todos los documentos que forman
    // parte del proceso del convenio (oficios, dictamen, opiniones, expediente,
    // etc.), en el orden cronológico en que fueron incorporados al trámite.
    const documentos = await this.prisma.documents.findMany({
      where: {
        agreement_id: BigInt(agreementId),
        adenda_id: null,
        deliverable_id: null,
        OR: [{ stage: 'ETAPA_1_PROPUESTA' }, { stage: null }],
        NOT: { document_types: { code: 'OFICIO_RESPUESTA_RECTORADO' } },
      },
      include: {
        document_types: { select: { name: true } },
      },
      orderBy: { id: 'asc' },
    });
    const referencia = buildOficioRectoradoReferencia(documentos);

    const asunto = `REMISI&Oacute;N DE EXPEDIENTE T&Eacute;CNICO DEL ${title} PARA SU SUSCRIPCI&Oacute;N`;

    const [assets, css, firmaSello] = await Promise.all([
      this.pdfMerger.getOficioOpinionAssets(),
      this.pdfMerger.getOficioOpinionTemplateCss(),
      this.pdfMerger.getOficioSignatureStamp(),
    ]);

    const html = `
      ${buildOficioHeaderHtml(assets)}
      <div class="doc-date">Huancayo, ${fecha}</div>
      <div class="doc-number">OFICIO N&deg; ${oficio}</div>
      <div class="addressee">
        <p><strong>${destinatario}</strong></p>
        <p class="role">Rector&iacute;a</p>
        <p><br><u>Presente</u>.</p>
      </div>
      <div class="subject-line">
        <div class="subject-label">ASUNTO:</div>
        <div class="subject-content">${asunto}</div>
      </div>
      <div class="subject-line">
        <div class="subject-label">Referencia:</div>
        <div class="subject-content">${referencia}</div>
      </div>
      <div class="body-text">
        <p>Luego de un atento y cordial saludo me dirijo a usted, a fin de remitir el expediente t&eacute;cnico del
        <strong>${title}</strong>, conjuntamente con la propuesta de
        convenio y las opiniones emitidas, para su revisi&oacute;n y la suscripci&oacute;n correspondiente del mencionado
        convenio de cooperaci&oacute;n interinstitucional.</p>
      </div>
      <div class="closing">
        Sin otro particular, propicio la ocasi&oacute;n para expresarle las muestras de mi consideraci&oacute;n y estima personal.
      </div>
      <div class="signature-atentamente">Atentamente,</div>
      ${buildOficioSignatureHtml(firmaSello)}
      <div class="footer">
        c.c. Archivo
      </div>
    `;

    return { html, css };
  }

  /**
   * Genera el oficio de solicitud de opinión a partir del cuerpo editable
   * recibido, lo adjunta automáticamente como documento del proceso y marca la
   * solicitud como enviada. Todo en una sola transacción.
   */
  async generateOficioOpinion(
    opinionRequestId: number,
    dto: {
      bodyHtml: string;
      sent_via?: string;
      adesa_number?: string;
      oficio_number?: string;
      directed_to?: string;
    },
    userId?: number,
  ) {
    const request = await this.prisma.opinion_requests.findUnique({
      where: { id: BigInt(opinionRequestId) },
      include: {
        agreements: true,
        dependencias: { select: { name: true, code: true } },
        adendas: {
          select: { id: true, correlative: true, type: true, status: true },
        },
      },
    });

    if (!request) {
      throw new NotFoundException(
        `Solicitud de opinión #${opinionRequestId} no encontrada`,
      );
    }

    if (
      request.adenda_id != null &&
      request.adendas?.status !== 'EN_OPINIONES'
    ) {
      throw new BadRequestException(
        `La adenda asociada ya está ${request.adendas?.status ?? 'cerrada'} y no admite cambios.`,
      );
    }

    // Sin oficio previo (GENERADA) es la primera emisión; en cualquier otro
    // estado se regenera el oficio existente conservando el estado de la
    // solicitud. La edición está disponible en todo momento.
    if (request.status === 'CANCELADA') {
      throw new BadRequestException(
        'No se puede generar oficio para una solicitud cancelada.',
      );
    }

    const isCorrection = request.status !== 'GENERADA';
    const nextStatus =
      request.status === 'GENERADA' || request.status === 'OBSERVADA'
        ? 'ENVIADA'
        : request.status;

    if (!dto.bodyHtml || !dto.bodyHtml.trim()) {
      throw new BadRequestException(
        'El cuerpo del oficio no puede estar vacío.',
      );
    }

    // Se consulta siempre cualquier oficio previo de esta solicitud para
    // retirarlo en la transacción y evitar duplicados o sufijos (1) en OBS.
    const previousDocs = await this.prisma.documents.findMany({
      where: {
        opinion_request_id: BigInt(opinionRequestId),
        document_types: { code: 'OFICIO_SOLICITUD_OPINION' },
      },
      select: { id: true, file_path: true },
    });

    const depCode =
      request.dependencias?.code?.trim() ||
      request.dependencias?.name?.trim() ||
      'DEP';
    const targetOpinionDir = request.adendas
      ? adendaOpinionDir(
          request.agreements?.tramite_code,
          request.agreements?.created_at,
          request.adendas.correlative,
          depCode,
          request.agreement_id,
        )
      : opinionDir(
          request.agreements?.tramite_code,
          request.agreements?.created_at,
          depCode,
          request.agreement_id,
        );

    // El número de oficio se sobrescribe dentro de `renderOficioOpinionPdf`
    // (ver `applyOficioNumberToBody`), para que opinión, rectorado y solicitud
    // compartan un único criterio.
    const filename = await this.pdfMerger.renderOficioOpinionPdf(
      dto.bodyHtml,
      dto.oficio_number,
      request.agreements?.tramite_code,
      request.agreements?.created_at,
      {
        customSubdir: targetOpinionDir,
        agreementId: request.agreement_id,
        ...(previousDocs.length > 0
          ? { ignorePaths: previousDocs.map((d) => d.file_path) }
          : {}),
      },
    );

    const docType = await this.prisma.document_types.findUnique({
      where: { code: 'OFICIO_SOLICITUD_OPINION' },
    });

    const agreementId = request.agreement_id;

    const newPath = storePath(filename);
    let replacedDocs: Array<{ id: bigint; file_path: string }> = [];

    try {
      const result = await this.prisma.$transaction(
        async (tx) => {
          await this.lockAgreementRow(tx, BigInt(agreementId));

          const txPreviousDocs = await tx.documents.findMany({
            where: {
              opinion_request_id: BigInt(opinionRequestId),
              document_types: { code: 'OFICIO_SOLICITUD_OPINION' },
            },
            select: { id: true, file_path: true },
          });
          replacedDocs = txPreviousDocs;

          const updatedCount = await tx.opinion_requests.updateMany({
            where: {
              id: BigInt(opinionRequestId),
              status: { not: 'CANCELADA' },
            },
            data: {
              status: nextStatus,
              sent_via: dto.sent_via ?? request.sent_via ?? null,
              adesa_number: dto.adesa_number ?? request.adesa_number ?? null,
              oficio_number: dto.oficio_number ?? request.oficio_number,
              directed_to: dto.directed_to ?? request.directed_to,
              sent_at: isCorrection ? request.sent_at : new Date(),
              observations:
                request.status === 'OBSERVADA' ? null : request.observations,
              updated_at: new Date(),
            },
          });

          if (updatedCount.count === 0) {
            throw new ConflictException(
              'La solicitud fue cancelada o eliminada de forma concurrente.',
            );
          }

          if (txPreviousDocs.length > 0) {
            await tx.documents.deleteMany({
              where: { id: { in: txPreviousDocs.map((d) => d.id) } },
            });
          }

          await tx.documents.create({
            data: {
              agreements: { connect: { id: BigInt(agreementId) } },
              opinion_requests: { connect: { id: BigInt(opinionRequestId) } },
              ...(request.adenda_id != null
                ? { adendas: { connect: { id: request.adenda_id } } }
                : {}),
              name:
                (request.adendas
                  ? `Oficio de Solicitud de Opinión Adenda N° ${String(request.adendas.correlative).padStart(2, '0')} - `
                  : 'Oficio de Solicitud de Opinión - ') +
                (request.dependencias?.name ?? 'Dependencia'),
              file_path: newPath,
              original_name: `${normalizeOficioNumber(dto.oficio_number)}.pdf`,
              extension: 'pdf',
              document_types: docType
                ? { connect: { id: docType.id } }
                : undefined,
              direction: 'SALIDA',
              stage: request.stage,
              uploaded_by:
                userId != null
                  ? { connect: { id: BigInt(userId) } }
                  : undefined,
              created_at: new Date(),
              updated_at: new Date(),
            },
          });

          const updated = await tx.opinion_requests.findUniqueOrThrow({
            where: { id: BigInt(opinionRequestId) },
          });

          await this.logEvent(
            BigInt(agreementId),
            isCorrection ? 'OFICIO_SOLICITUD_CORREGIDO' : 'SOLICITUD_ENVIADA',
            isCorrection
              ? 'Oficio de solicitud de opinión regenerado (corrección).'
              : 'Oficio de solicitud de opinión generado y adjuntado automáticamente.',
            {
              actorUserId: userId,
              fromValue: request.status,
              toValue: nextStatus,
              opinionRequestId: BigInt(opinionRequestId),
              metadata: {
                sent_via: dto.sent_via ?? null,
              },
            },
            request.stage,
            tx,
          );

          if (
            !isCorrection &&
            request.stage === 'ETAPA_1_PROPUESTA' &&
            !request.adenda_id &&
            request.agreements.process_status === 'RECEPCIONADA'
          ) {
            await this.applyTransition(
              tx,
              BigInt(agreementId),
              'OPINIONES_EN_CURSO',
              'OPINIONES_EN_CURSO',
              'El proceso pasó a opiniones en curso tras el primer envío.',
              { actorUserId: userId },
            );
          }

          return updated;
        },
        { maxWait: 10000, timeout: 30000 },
      );

      // Purga los oficios reemplazados en OBS, después del commit.
      for (const doc of replacedDocs) {
        if (doc.file_path && doc.file_path !== newPath) {
          try {
            await this.storage.removeRel(doc.file_path);
          } catch (e) {
            if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              this.logger?.warn?.(
                `No se pudo eliminar el oficio anterior: ${doc.file_path}`,
              );
            }
          }
        }
      }

      return serializeBigInt(result);
    } catch (err) {
      // Si falla la transacción, elimina el PDF generado para no dejar archivos huérfanos.
      try {
        await this.storage.removeRel(filename);
      } catch {
        // el archivo ya no existe o no se pudo borrar: se ignora.
      }
      throw err as Error;
    }
  }

  /**
   * Adjunta un oficio de solicitud de opinión ya emitido y marca la solicitud
   * como enviada. Es la alternativa a `generateOficioOpinion` cuando el oficio
   * existe en papel o se redactó por fuera del sistema: produce exactamente el
   * mismo resultado (misma transición GENERADA → ENVIADA, mismo tipo de
   * documento, misma carpeta en el bucket y mismo emparejamiento en el merge
   * del expediente), pero sin pasar por el editor HTML.
   */
  async uploadOficioOpinion(
    opinionRequestId: number,
    file: UploadFile,
    dto: {
      oficio_number?: string;
      adesa_number?: string;
      sent_at?: string;
      sent_via?: string;
      directed_to?: string;
    },
    userId?: number,
  ) {
    const request = await this.prisma.opinion_requests.findUnique({
      where: { id: BigInt(opinionRequestId) },
      include: {
        agreements: true,
        dependencias: { select: { name: true, code: true } },
        adendas: {
          select: { id: true, correlative: true, type: true, status: true },
        },
      },
    });

    if (!request) {
      throw new NotFoundException(
        `Solicitud de opinión #${opinionRequestId} no encontrada`,
      );
    }

    if (
      request.adenda_id != null &&
      request.adendas?.status !== 'EN_OPINIONES'
    ) {
      throw new BadRequestException(
        `La adenda asociada ya está ${request.adendas?.status ?? 'cerrada'} y no admite cambios.`,
      );
    }

    // Sin oficio previo (GENERADA) es la primera carga; en cualquier otro estado
    // se reemplaza el oficio existente conservando el estado de la solicitud.
    // La edición está disponible en todo momento.
    if (request.status === 'CANCELADA') {
      throw new BadRequestException(
        'No se puede generar oficio para una solicitud cancelada.',
      );
    }

    const isCorrection = request.status !== 'GENERADA';

    if (!file) {
      throw new BadRequestException('Debe adjuntar el archivo del oficio.');
    }

    const agreement = request.agreements;
    if (!agreement) {
      throw new NotFoundException(
        `El convenio de la solicitud #${opinionRequestId} no existe`,
      );
    }

    const originalName = normalizeUploadName(file.originalname);
    const ext = '.' + (originalName.split('.').pop()?.toLowerCase() ?? '');
    if (ext !== '.pdf') {
      throw new BadRequestException(
        `El oficio de solicitud de opinión solo acepta archivos .pdf. Archivo recibido: ${ext || '(sin extensión)'}`,
      );
    }

    const docType = await this.prisma.document_types.findUnique({
      where: { code: 'OFICIO_SOLICITUD_OPINION' },
    });

    const dependenciaName = request.dependencias?.name ?? 'Dependencia';
    const depCode =
      request.dependencias?.code?.trim() ||
      request.dependencias?.name?.trim() ||
      'DEP';
    const targetOpinionDir = request.adendas
      ? adendaOpinionDir(
          agreement.tramite_code,
          agreement.created_at,
          request.adendas.correlative,
          depCode,
          agreement.id,
        )
      : opinionDir(
          agreement.tramite_code,
          agreement.created_at,
          depCode,
          agreement.id,
        );

    // Se consulta siempre cualquier oficio previo de esta solicitud para
    // retirarlo en la transacción y permitir reutilizar el nombre original en OBS.
    const previousDocs = await this.prisma.documents.findMany({
      where: {
        opinion_request_id: BigInt(opinionRequestId),
        document_types: { code: 'OFICIO_SOLICITUD_OPINION' },
      },
      select: { id: true, file_path: true },
    });

    // Conserva el nombre original del archivo subido dentro de la subcarpeta
    // opiniones/{código_dependencia}/ del convenio.
    const relPath = await storeUploadedDocument(
      this.storage,
      file,
      agreement.tramite_code,
      agreement.created_at,
      {
        customDir: targetOpinionDir,
        agreementId: agreement.id,
        ...(previousDocs.length > 0
          ? { ignorePaths: previousDocs.map((d) => d.file_path) }
          : {}),
      },
    );

    const sentAt = dto.sent_at ? toUtcCalendarNoon(dto.sent_at) : new Date();
    let replacedUploadDocs: Array<{ id: bigint; file_path: string }> = [];

    try {
      const result = await this.prisma.$transaction(
        async (tx) => {
          await this.lockAgreementRow(tx, BigInt(request.agreement_id));

          const txPreviousDocs = await tx.documents.findMany({
            where: {
              opinion_request_id: BigInt(opinionRequestId),
              document_types: { code: 'OFICIO_SOLICITUD_OPINION' },
            },
            select: { id: true, file_path: true },
          });
          replacedUploadDocs = txPreviousDocs;

          if (txPreviousDocs.length > 0) {
            await tx.documents.deleteMany({
              where: { id: { in: txPreviousDocs.map((d) => d.id) } },
            });
          }

          await tx.documents.create({
            data: {
              agreements: { connect: { id: BigInt(request.agreement_id) } },
              opinion_requests: { connect: { id: BigInt(opinionRequestId) } },
              ...(request.adenda_id != null
                ? { adendas: { connect: { id: request.adenda_id } } }
                : {}),
              name:
                (request.adendas
                  ? `Oficio de Solicitud de Opinión Adenda N° ${String(request.adendas.correlative).padStart(2, '0')} - `
                  : 'Oficio de Solicitud de Opinión - ') + dependenciaName,
              file_path: relPath,
              original_name: originalName,
              extension: 'pdf',
              document_types: docType
                ? { connect: { id: docType.id } }
                : undefined,
              direction: 'SALIDA',
              stage: request.stage,
              uploaded_by:
                userId != null
                  ? { connect: { id: BigInt(userId) } }
                  : undefined,
              created_at: new Date(),
              updated_at: new Date(),
            },
          });

          const nextStatus =
            request.status === 'GENERADA' || request.status === 'OBSERVADA'
              ? 'ENVIADA'
              : request.status;

          // Guarda por estado: la solicitud debe seguir existiendo y no estar
          // cancelada (cubre además dos cargas concurrentes sobre la misma
          // solicitud: la segunda encuentra el estado ya movido).
          const updated = await tx.opinion_requests.updateMany({
            where: {
              id: BigInt(opinionRequestId),
              status: { not: 'CANCELADA' },
            },
            data: {
              status: nextStatus,
              oficio_number: dto.oficio_number ?? request.oficio_number,
              adesa_number: dto.adesa_number ?? request.adesa_number ?? null,
              sent_via: dto.sent_via ?? request.sent_via,
              directed_to: dto.directed_to ?? request.directed_to,
              sent_at: isCorrection ? (request.sent_at ?? sentAt) : sentAt,
              observations:
                request.status === 'OBSERVADA' ? null : request.observations,
              updated_at: new Date(),
            },
          });

          if (updated.count === 0) {
            throw new ConflictException(
              `La solicitud no admite cambios en su estado actual (${request.status}).`,
            );
          }

          const result = await tx.opinion_requests.findUniqueOrThrow({
            where: { id: BigInt(opinionRequestId) },
          });

          await this.logEvent(
            request.agreement_id,
            isCorrection ? 'OFICIO_SOLICITUD_CORREGIDO' : 'SOLICITUD_ENVIADA',
            isCorrection
              ? 'Oficio de solicitud de opinión reemplazado (corrección).'
              : 'Oficio de solicitud de opinión cargado manualmente y adjuntado al expediente.',
            {
              actorUserId: userId,
              fromValue: request.status,
              toValue: nextStatus,
              opinionRequestId: BigInt(opinionRequestId),
              metadata: JSON.parse(
                JSON.stringify({
                  sent_via: dto.sent_via ?? null,
                  source: isCorrection ? 'correccion' : 'carga_manual',
                  original_name: originalName,
                }),
              ) as Record<string, unknown>,
            },
            request.stage,
            tx,
          );

          if (
            !isCorrection &&
            request.stage === 'ETAPA_1_PROPUESTA' &&
            !request.adenda_id &&
            agreement.process_status === 'RECEPCIONADA'
          ) {
            await this.applyTransition(
              tx,
              request.agreement_id,
              'OPINIONES_EN_CURSO',
              'OPINIONES_EN_CURSO',
              'El proceso pasó a opiniones en curso tras el primer envío.',
              { actorUserId: userId },
            );
          }

          return result;
        },
        { maxWait: 10000, timeout: 30000 },
      );

      // Purga los oficios reemplazados en OBS, después del commit.
      for (const doc of replacedUploadDocs) {
        if (doc.file_path && doc.file_path !== relPath) {
          try {
            await this.storage.removeRel(doc.file_path);
          } catch (e) {
            if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              this.logger?.warn?.(
                `No se pudo eliminar el oficio anterior: ${doc.file_path}`,
              );
            }
          }
        }
      }

      return serializeBigInt(result);
    } catch (err) {
      // Si falla la transacción, elimina el PDF subido para no dejar archivos
      // huérfanos en el bucket.
      try {
        await this.storage.removeRel(relPath);
      } catch {
        // el archivo ya no existe o no se pudo borrar: se ignora.
      }
      throw err as Error;
    }
  }

  /**
   * Genera el oficio de envío del expediente técnico a Rectorado (fin de E1)
   * a partir del cuerpo editable, reutilizando la misma plantilla del oficio
   * de opinión. Reemplaza la carga manual: el PDF se renderiza, se adjunta como
   * documento del proceso (OFICIO_RESPUESTA_RECTORADO) y se registra el evento.
   */
  async generateOficioRectorado(
    agreementId: number,
    dto: { bodyHtml: string; oficio_number?: string },
    userId?: number,
  ) {
    const agreement = await this.getAgreementOrThrow(agreementId);

    if (!dto.bodyHtml || !dto.bodyHtml.trim()) {
      throw new BadRequestException(
        'El cuerpo del oficio no puede estar vacío.',
      );
    }

    // Idempotencia por tipo: si el oficio ya fue generado, esto es una
    // regeneración (corrección) y solo se reemplaza el archivo existente.
    const previousDocs = await this.prisma.documents.findMany({
      where: {
        agreement_id: BigInt(agreementId),
        document_types: { code: 'OFICIO_RESPUESTA_RECTORADO' },
      },
      select: { id: true, file_path: true },
    });

    // El número de oficio se sobrescribe dentro de `renderOficioOpinionPdf`
    // (ver `applyOficioNumberToBody`).
    const filename = await this.pdfMerger.renderOficioOpinionPdf(
      dto.bodyHtml,
      dto.oficio_number,
      agreement.tramite_code,
      agreement.created_at,
      {
        agreementId: agreement.id,
        ...(previousDocs.length > 0
          ? { ignorePaths: previousDocs.map((d) => d.file_path) }
          : {}),
      },
    );

    const docType = await this.prisma.document_types.findUnique({
      where: { code: 'OFICIO_RESPUESTA_RECTORADO' },
    });

    const isCorrection = previousDocs.length > 0;

    const newPath = storePath(filename);
    let replacedRectoradoDocs: Array<{ id: bigint; file_path: string }> = [];

    try {
      await this.prisma.$transaction(
        async (tx) => {
          await this.lockAgreementRow(tx, BigInt(agreementId));

          const txPreviousDocs = await tx.documents.findMany({
            where: {
              agreement_id: BigInt(agreementId),
              document_types: { code: 'OFICIO_RESPUESTA_RECTORADO' },
            },
            select: { id: true, file_path: true },
          });
          replacedRectoradoDocs = txPreviousDocs;

          if (txPreviousDocs.length > 0) {
            await tx.documents.deleteMany({
              where: { id: { in: txPreviousDocs.map((d) => d.id) } },
            });
          }

          await tx.documents.create({
            data: {
              agreements: { connect: { id: BigInt(agreementId) } },
              name: 'Oficio de Respuesta a Rectorado',
              file_path: newPath,
              original_name: `${normalizeOficioNumber(dto.oficio_number)}.pdf`,
              extension: 'pdf',
              document_types: docType
                ? { connect: { id: docType.id } }
                : undefined,
              direction: 'SALIDA',
              stage: 'ETAPA_1_PROPUESTA',
              uploaded_by:
                userId != null
                  ? { connect: { id: BigInt(userId) } }
                  : undefined,
              created_at: new Date(),
              updated_at: new Date(),
            },
          });

          await this.logEvent(
            BigInt(agreementId),
            isCorrection
              ? 'OFICIO_RECTORADO_REEMPLAZADO'
              : 'OFICIO_ENVIADO_RECTORADO',
            isCorrection
              ? 'Oficio de envío del expediente técnico a Rectorado regenerado (corrección).'
              : 'Oficio de envío del expediente técnico a Rectorado generado y adjuntado automáticamente.',
            {
              actorUserId: userId,
              metadata: {
                oficio_number: dto.oficio_number ?? null,
              },
            },
            'ETAPA_1_PROPUESTA',
            tx,
          );
        },
        { maxWait: 10000, timeout: 30000 },
      );

      // Purga los oficios reemplazados en OBS, después del commit.
      for (const doc of replacedRectoradoDocs) {
        if (doc.file_path && doc.file_path !== newPath) {
          try {
            await this.storage.removeRel(doc.file_path);
          } catch (e) {
            if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              this.logger?.warn?.(
                `No se pudo eliminar el oficio a Rectorado anterior: ${doc.file_path}`,
              );
            }
          }
        }
      }

      return serializeBigInt({ id: BigInt(agreementId), ok: true });
    } catch (err) {
      try {
        await this.storage.removeRel(filename);
      } catch {
        // el archivo ya no existe o no se pudo borrar: se ignora.
      }
      throw err as Error;
    }
  }

  // ─── Documentos tipados del expediente ──────────────────────────────────────

  async uploadProcessDocument(
    agreementId: number,
    file: UploadFile | undefined,
    dto: {
      document_type_code: string;
      direction?: string;
    },
    userId?: number,
  ) {
    if (!file) {
      throw new BadRequestException('Debe adjuntar un archivo.');
    }

    if (GENERATED_DOC_TYPES.has(dto.document_type_code)) {
      throw new BadRequestException(
        `El documento "${dto.document_type_code}" es generado por el sistema y no puede subirse manualmente.`,
      );
    }

    const agreement = await this.getAgreementOrThrow(agreementId);

    const docType = await this.prisma.document_types.findUnique({
      where: { code: dto.document_type_code },
    });

    if (!docType) {
      throw new BadRequestException(
        `Tipo de documento "${dto.document_type_code}" no registrado en el catálogo.`,
      );
    }

    const isSingleton = SINGLETON_REPLACEABLE_DOC_TYPES.has(
      dto.document_type_code,
    );

    if (isSingleton) {
      const preExisting = await this.prisma.documents.findFirst({
        where: {
          agreement_id: BigInt(agreementId),
          document_types: { code: dto.document_type_code },
        },
        select: { id: true },
      });
      if (preExisting) {
        throw new ConflictException(
          `Ya existe un documento de tipo "${docType.name}" en este trámite. Use "Reemplazar" para corregirlo.`,
        );
      }
    }

    const originalName = normalizeUploadName(file.originalname);
    const ext = '.' + (originalName.split('.').pop()?.toLowerCase() ?? '');
    const requiredExts = DOC_TYPE_EXTENSIONS[dto.document_type_code];
    if (requiredExts && !requiredExts.has(ext)) {
      throw new BadRequestException(
        `El documento "${docType.name}" solo acepta archivos ${[...requiredExts].join(', ')}. Archivo recibido: ${ext || '(sin extensión)'}`,
      );
    }

    const relPath = await storeUploadedDocument(
      this.storage,
      file,
      agreement.tramite_code,
      agreement.created_at,
      { agreementId: agreement.id },
    );

    const document = await this.prisma
      .$transaction(
        async (tx) => {
          if (isSingleton) {
            const alreadyExists = await tx.documents.findFirst({
              where: {
                agreement_id: BigInt(agreementId),
                document_types: { code: dto.document_type_code },
              },
              select: { id: true },
            });
            if (alreadyExists) {
              throw new ConflictException(
                `Ya existe un documento de tipo "${docType.name}" en este trámite. Use "Reemplazar" para corregirlo.`,
              );
            }
          }

          const STAGE_1_DOC_CODES = new Set([
            'DICTAMEN',
            'DOCUMENTO_DE_ORIGEN',
            'PROPUESTA_CONVENIO',
            'PROPUESTA_CONVENIO_FIRMA',
            'INFORME_TECNICO_OCRI',
            'EXPEDIENTE_TECNICO',
            'OFICIO_RESPUESTA_RECTORADO',
          ]);
          const docStage = STAGE_1_DOC_CODES.has(docType.code)
            ? 'ETAPA_1_PROPUESTA'
            : agreement.stage;

          const doc = await tx.documents.create({
            data: {
              agreements: { connect: { id: BigInt(agreementId) } },
              name: docType.name,
              file_path: relPath,
              original_name: originalName,
              extension: originalName.split('.').pop()?.slice(0, 10) ?? 'pdf',
              document_types: { connect: { id: docType.id } },
              direction: (dto.direction as never) ?? docType.direction,
              stage: docStage,
              uploaded_by:
                userId != null
                  ? { connect: { id: BigInt(userId) } }
                  : undefined,
              created_at: new Date(),
              updated_at: new Date(),
            },
          });

          await this.logEvent(
            BigInt(agreementId),
            'DOCUMENTO_SUBIDO',
            `Se incorporó al expediente el documento "${docType.name}".`,
            { actorUserId: userId },
            docStage,
            tx,
          );

          return doc;
        },
        { maxWait: 10000, timeout: 30000 },
      )
      .catch(async (err) => {
        try {
          await this.storage.removeRel(relPath);
        } catch {
          // best-effort cleanup
        }
        throw err;
      });

    return serializeBigInt(stripDocumentFilePath(document));
  }

  /**
   * Reemplaza el archivo de un documento ya incorporado al expediente,
   * conservando su `id` (y por tanto sus vínculos y su lugar en el proceso).
   *
   * Pensado para corregir un documento cargado por error. Disponible en
   * cualquier estado del trámite y deja traza en `process_events`. Además
   * colapsa los duplicados del mismo tipo para que el expediente quede con una
   * sola copia por tipo.
   *
   * Los documentos generados por el sistema (expediente, oficios) y los
   * oficios de opinión quedan fuera: se corrigen regenerándolos o desde la
   * solicitud, respectivamente.
   */
  async replaceProcessDocument(
    agreementId: number,
    docId: number,
    file: UploadFile,
    dto: { direction?: string },
    userId?: number,
  ) {
    const agreement = await this.getAgreementOrThrow(agreementId);

    if (!file) {
      throw new BadRequestException('Debe adjuntar el archivo de reemplazo.');
    }

    const doc = await this.prisma.documents.findFirst({
      where: { id: BigInt(docId), agreement_id: BigInt(agreementId) },
      include: { document_types: { select: { code: true, name: true } } },
    });

    if (!doc) {
      throw new NotFoundException(
        `Documento #${docId} no encontrado en el trámite #${agreementId}.`,
      );
    }

    if (doc.opinion_request_id) {
      throw new BadRequestException(
        'El oficio de opinión se corrige desde su solicitud ("Cambiar Oficio"), no reemplazando el archivo.',
      );
    }

    if (doc.deliverable_id != null || doc.adenda_id != null) {
      throw new BadRequestException(
        'Los documentos de entregables o adendas se gestionan desde la Etapa 3.',
      );
    }

    const code = doc.document_types?.code ?? null;
    if (this.isGeneratedDocument(code)) {
      throw new BadRequestException(
        'Este documento lo genera el sistema automáticamente: use "Regenerar" para rehacerlo con los datos actuales.',
      );
    }

    const originalName = normalizeUploadName(file.originalname);
    const ext = '.' + (originalName.split('.').pop()?.toLowerCase() ?? '');
    const requiredExts = code ? DOC_TYPE_EXTENSIONS[code] : undefined;
    if (requiredExts && !requiredExts.has(ext)) {
      throw new BadRequestException(
        `El documento "${doc.document_types?.name ?? code}" solo acepta archivos ${[...requiredExts].join(', ')}. Archivo recibido: ${ext || '(sin extensión)'}`,
      );
    }

    // Solo se colapsan copias previas en tipos estrictamente singleton con código
    // conocido (p. ej. DICTAMEN o CONVENIO_FIRMADO). Cuando `code` es null o el
    // tipo admite múltiples archivos (DOCUMENTO_DE_ORIGEN), nunca se borran
    // otros documentos del convenio.
    const duplicates =
      code !== null && SINGLETON_REPLACEABLE_DOC_TYPES.has(code)
        ? await this.prisma.documents.findMany({
            where: {
              agreement_id: BigInt(agreementId),
              id: { not: doc.id },
              document_types: { code },
            },
            select: { id: true, file_path: true },
          })
        : [];

    const relPath = await storeUploadedDocument(
      this.storage,
      file,
      agreement.tramite_code,
      agreement.created_at,
      {
        agreementId: agreement.id,
        ignorePaths: [doc.file_path, ...duplicates.map((d) => d.file_path)],
      },
    );

    const now = new Date();
    const dupNote =
      duplicates.length > 0
        ? ` Se descartaron ${duplicates.length} copia(s) duplicada(s).`
        : '';

    try {
      await this.prisma.$transaction(
        async (tx) => {
          await tx.documents.update({
            where: { id: doc.id },
            data: {
              file_path: relPath,
              original_name: originalName,
              extension: originalName.split('.').pop()?.slice(0, 10) ?? 'pdf',
              ...(dto.direction ? { direction: dto.direction as never } : {}),
              uploaded_by:
                userId != null
                  ? { connect: { id: BigInt(userId) } }
                  : undefined,
              updated_at: now,
            },
          });

          if (duplicates.length > 0) {
            await tx.documents.deleteMany({
              where: { id: { in: duplicates.map((d) => d.id) } },
            });
          }

          await this.logEvent(
            BigInt(agreementId),
            'DOCUMENTO_REEMPLAZADO',
            `Se reemplazó el documento "${doc.name}".${dupNote}`,
            {
              actorUserId: userId,
              metadata: {
                document_id: Number(doc.id),
                document_type: code,
                previous_name: doc.original_name ?? doc.name,
                new_name: originalName,
                duplicates_removed: duplicates.length,
              },
            },
            doc.stage ?? agreement.stage,
            tx,
          );
        },
        { maxWait: 10000, timeout: 30000 },
      );
    } catch (err) {
      // Si falla la transacción, el archivo nuevo queda huérfano: se purga.
      try {
        await this.storage.removeRel(relPath);
      } catch {
        // best-effort
      }
      throw err as Error;
    }

    // Purga en OBS de los archivos sustituidos, SIEMPRE después del commit: si
    // el borrado falla solo queda un PDF huérfano, nunca un documento perdido.
    const stale: string[] = [];
    if (doc.file_path && doc.file_path !== relPath) stale.push(doc.file_path);
    for (const dup of duplicates) {
      if (dup.file_path && dup.file_path !== relPath) stale.push(dup.file_path);
    }
    for (const path of stale) {
      try {
        await this.storage.removeRel(path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          this.logger?.warn?.(
            `No se pudo eliminar el archivo anterior: ${path}`,
          );
        }
      }
    }

    const updated = await this.prisma.documents.findUniqueOrThrow({
      where: { id: doc.id },
      include: { document_types: { select: { code: true, name: true } } },
    });

    return serializeBigInt(stripDocumentFilePath(updated));
  }

  // ─── E1 · Generar expediente técnico (merge automático de opiniones) ───────

  /**
   * Genera el expediente técnico fusionando automáticamente todos los
   * Oficios de Respuesta de Opinión en un solo PDF ordenado cronológicamente inverso.
   * Retorna el documento generado.
   */
  async generateExpediente(agreementId: number, userId?: number) {
    const agreement = await this.getAgreementOrThrow(agreementId);

    const opinionRequests = await this.assertOpinionsResolved(
      agreementId,
      'generar el expediente',
    );

    let filename: string;
    try {
      filename = await this.pdfMerger.mergeOpinionResponses(
        agreementId,
        agreement.tramite_code,
        agreement.created_at,
      );
    } catch (err) {
      this.logger?.error?.(
        `No se generó el expediente de ${agreement.tramite_code ?? `Propuesta #${agreementId}`}; se conserva el anterior.`,
        err as Error,
      );
      throw err;
    }

    const docType = await this.prisma.document_types.findFirst({
      where: { code: 'EXPEDIENTE_TECNICO' },
    });

    const newPath = storePath(filename);
    let previousDocs: Array<{ id: bigint; file_path: string }> = [];

    const document = await this.prisma
      .$transaction(
        async (tx) => {
          previousDocs = await tx.documents.findMany({
            where: {
              agreement_id: BigInt(agreementId),
              document_types: { code: 'EXPEDIENTE_TECNICO' },
            },
            select: { id: true, file_path: true },
          });
          if (previousDocs.length > 0) {
            await tx.documents.deleteMany({
              where: { id: { in: previousDocs.map((d) => d.id) } },
            });
          }

          const doc = await tx.documents.create({
            data: {
              agreement_id: BigInt(agreementId),
              name: 'Expediente Técnico',
              file_path: newPath,
              original_name: 'expediente-tecnico.pdf',
              extension: 'pdf',
              document_type_id: docType?.id ?? null,
              direction: 'INTERNO',
              stage: 'ETAPA_1_PROPUESTA',
              created_at: new Date(),
              updated_at: new Date(),
            },
          });

          await this.logEvent(
            BigInt(agreementId),
            'EXPEDIENTE_GENERADO',
            `Expediente técnico generado automáticamente a partir de ${opinionRequests.length} opiniones de dependencias.`,
            { actorUserId: userId },
            'ETAPA_1_PROPUESTA',
            tx,
          );

          return doc;
        },
        { maxWait: 10000, timeout: 30000 },
      )
      .catch(async (err) => {
        try {
          await this.storage.removeRel(newPath);
        } catch {
          // best-effort: si el borrado falla queda un objeto huérfano.
        }
        throw err;
      });

    for (const prev of previousDocs) {
      if (prev.file_path && prev.file_path !== newPath) {
        try {
          await this.storage.removeRel(prev.file_path);
        } catch (e) {
          if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            this.logger?.warn?.(
              `No se pudo eliminar el expediente anterior: ${prev.file_path}`,
            );
          }
        }
      }
    }

    return serializeBigInt(stripDocumentFilePath(document));
  }

  // ─── E1 · Expediente técnico elaborado ──────────────────────────────────────

  /**
   * OCRI concluye la recopilación de opiniones y elabora el expediente técnico.
   * Auto-genera el expediente técnico (merge de PDFs) si no existe.
   * Exige INFORME_TECNICO_OCRI subido manualmente.
   */
  async finalizeExpediente(agreementId: number, userId?: number) {
    const agreement = await this.getAgreementOrThrow(agreementId);

    if (agreement.process_status !== 'OPINIONES_COMPLETAS') {
      throw new BadRequestException(
        `El expediente se finaliza desde OPINIONES_COMPLETAS. Estado actual: ${agreement.process_status}`,
      );
    }

    await this.assertOpinionsResolved(
      agreementId,
      'concluir el expediente técnico',
    );

    const hasExpediente = await this.prisma.documents.findFirst({
      where: {
        agreement_id: BigInt(agreementId),
        document_types: { code: 'EXPEDIENTE_TECNICO' },
      },
      select: { id: true },
    });

    let generatedRelPath: string | null = null;
    let docTypeId: bigint | null = null;
    if (!hasExpediente) {
      const filename = await this.pdfMerger.mergeOpinionResponses(
        agreementId,
        agreement.tramite_code,
        agreement.created_at,
      );
      generatedRelPath = storePath(filename);
      const docType = await this.prisma.document_types.findFirst({
        where: { code: 'EXPEDIENTE_TECNICO' },
        select: { id: true },
      });
      docTypeId = docType?.id ?? null;
    }

    let persistedGeneratedExpediente = false;
    const updated = await this.prisma
      .$transaction(
        async (tx) => {
          if (generatedRelPath) {
            const concurrentExp = await tx.documents.findFirst({
              where: {
                agreement_id: BigInt(agreementId),
                document_types: { code: 'EXPEDIENTE_TECNICO' },
              },
              select: { id: true },
            });
            if (!concurrentExp) {
              await tx.documents.create({
                data: {
                  agreement_id: BigInt(agreementId),
                  name: 'Expediente Técnico',
                  file_path: generatedRelPath,
                  original_name: 'expediente-tecnico.pdf',
                  extension: 'pdf',
                  document_type_id: docTypeId,
                  direction: 'INTERNO',
                  stage: 'ETAPA_1_PROPUESTA',
                  uploaded_by_id: userId != null ? BigInt(userId) : null,
                  created_at: new Date(),
                  updated_at: new Date(),
                },
              });
              persistedGeneratedExpediente = true;
              await this.logEvent(
                BigInt(agreementId),
                'EXPEDIENTE_GENERADO',
                'Expediente técnico generado automáticamente al concluir la etapa.',
                { actorUserId: userId },
                'ETAPA_1_PROPUESTA',
                tx,
              );
            }
          }

          await this.applyTransition(
            tx,
            BigInt(agreementId),
            'EXPEDIENTE_TECNICO_LISTO',
            'EXPEDIENTE_TECNICO_ELABORADO',
            'Expediente técnico elaborado con las opiniones de las dependencias fusionadas, la propuesta de convenio y la opinión de OCRI.',
            { actorUserId: userId },
          );

          return tx.agreements.findUnique({
            where: { id: BigInt(agreementId) },
            select: { id: true, process_status: true, stage: true },
          });
        },
        { maxWait: 10000, timeout: 30000 },
      )
      .catch(async (err) => {
        if (generatedRelPath) {
          try {
            await this.storage.removeRel(generatedRelPath);
          } catch (cleanupErr) {
            this.logger.warn(
              `No se pudo revertir el expediente generado ${generatedRelPath}: ${cleanupErr}`,
            );
          }
        }
        throw err;
      });

    // Si otra petición concurrente ya había persistido un expediente técnico,
    // el PDF recién subido no se referenció en BD: purgarlo para no dejar huérfano.
    if (generatedRelPath && !persistedGeneratedExpediente) {
      try {
        await this.storage.removeRel(generatedRelPath);
      } catch (cleanupErr) {
        this.logger.warn(
          `No se pudo purgar el expediente redundante ${generatedRelPath}: ${cleanupErr}`,
        );
      }
    }

    return serializeBigInt(updated);
  }

  // ─── E1 fin · Remitir a Rectorado ───────────────────────────────────────────

  async sendToRectorado(agreementId: number, userId?: number) {
    const agreement = await this.getAgreementOrThrow(agreementId);

    if (agreement.process_status !== 'EXPEDIENTE_TECNICO_LISTO') {
      throw new BadRequestException(
        `El envío a Rectorado exige EXPEDIENTE_TECNICO_LISTO. Estado actual: ${agreement.process_status}`,
      );
    }

    const uploadedCodes = await this.getUploadedDocumentCodes(agreementId);
    this.assertRequiredDocuments(
      uploadedCodes,
      REQUIRED_DOCS_TO_SEND_TO_RECTORADO,
      'Faltan documentos obligatorios para remitir a Rectorado',
    );

    const updated = await this.prisma.$transaction(
      async (tx) => {
        await this.applyTransition(
          tx,
          BigInt(agreementId),
          'ENVIADO_A_RECTORADO',
          'ENVIADO_A_RECTORADO',
          'OCRI remitió a Rectorado el expediente técnico, la propuesta de convenio y su opinión. Concluye la participación técnica de OCRI en esta etapa.',
          { actorUserId: userId },
        );

        return tx.agreements.findUnique({
          where: { id: BigInt(agreementId) },
          select: { id: true, process_status: true, stage: true },
        });
      },
      { maxWait: 10000, timeout: 30000 },
    );

    return serializeBigInt(updated);
  }

  // ─── Historial y documentos ─────────────────────────────────────────────────

  async getProcessEvents(agreementId: number, role?: string) {
    await this.assertReadableByRole(agreementId, role);
    const restricted = isRestrictedRole(role);

    const events = await this.prisma.process_events.findMany({
      where: {
        agreement_id: BigInt(agreementId),
        ...(restricted
          ? {
              OR: [{ stage: null }, { stage: { not: 'ETAPA_1_PROPUESTA' } }],
              opinion_request_id: null,
              event_type: { in: [...VIEWER_ALLOWED_EVENT_TYPES] },
            }
          : {}),
      },
      orderBy: [{ occurred_at: 'desc' }, { id: 'desc' }],
      take: 200,
    });

    // Se consultan los 200 más recientes en orden descendente y se invierten
    // para mantener el orden cronológico ascendente esperado por la UI sin
    // truncar los eventos recientes.
    events.reverse();

    const safeEvents = restricted
      ? events.map((ev) => sanitizeEventForViewer(ev))
      : events;

    return serializeBigInt(safeEvents);
  }

  async getProcessDocuments(agreementId: number, role?: string) {
    await this.assertReadableByRole(agreementId, role);
    const restricted = isRestrictedRole(role);

    const documents = await this.prisma.documents.findMany({
      where: {
        agreement_id: BigInt(agreementId),
        ...(restricted
          ? {
              OR: [{ stage: null }, { stage: { not: 'ETAPA_1_PROPUESTA' } }],
              opinion_request_id: null,
              AND: [
                {
                  OR: [
                    { adenda_id: null },
                    { adendas: { status: 'REGISTRADA' } },
                  ],
                },
                {
                  OR: [
                    { document_type_id: null },
                    {
                      document_types: {
                        code: { in: [...VIEWER_ALLOWED_DOC_CODES] },
                      },
                    },
                  ],
                },
              ],
            }
          : {}),
      },
      include: {
        document_types: { select: { code: true, name: true, direction: true } },
        opinion_requests: {
          select: {
            dependencias: { select: { code: true, name: true } },
          },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    return serializeBigInt(stripDocumentFilePaths(documents));
  }

  // ─── E2 · Decisión de Rectorado ────────────────────────────────────────────

  /**
   * Registra la respuesta de Rectorado:
   *  - REJECTED ("no suscrito"): notifica a la Entidad Solicitante y cierra el proceso.
   *  - APPROVED ("suscrito"): Rectorado remite el convenio firmado; continúa E2.
   */
  async rectorateDecision(
    agreementId: number,
    decision: 'APPROVED' | 'REJECTED',
    options?: {
      notificationMessage?: string;
      rectorate_oficio_number?: string;
    },
    file?: UploadFile,
    userId?: number,
  ) {
    const agreement = await this.getAgreementOrThrow(agreementId);

    if (agreement.process_status !== 'ENVIADO_A_RECTORADO') {
      throw new BadRequestException(
        `La decisión de Rectorado se registra desde ENVIADO_A_RECTORADO. Estado actual: ${agreement.process_status}`,
      );
    }

    if (decision !== 'APPROVED' && decision !== 'REJECTED') {
      throw new BadRequestException(
        `La decisión debe ser APPROVED o REJECTED. Valor recibido: ${String(
          decision ?? '(vacío)',
        )}`,
      );
    }

    if (decision === 'REJECTED' && !options?.notificationMessage?.trim()) {
      throw new BadRequestException(
        'Para un convenio NO SUSCRITO debe registrarse la notificación dirigida a la Entidad Solicitante.',
      );
    }

    if (decision === 'APPROVED' && file) {
      const ext = extname(normalizeUploadName(file.originalname)).toLowerCase();
      if (!DOC_TYPE_EXTENSIONS.CONVENIO_FIRMADO.has(ext)) {
        throw new BadRequestException(
          `El Convenio Firmado Escaneado solo admite archivos .pdf (recibido: ${ext || 'sin extensión'}).`,
        );
      }
    }

    const now = new Date();

    await this.withStoredFile(
      file,
      agreement,
      async (tx, relPath) => {
        if (decision === 'APPROVED') {
          await this.applyTransition(
            tx,
            BigInt(agreementId),
            'SUSCRITO',
            'CONVENIO_SUSCRITO',
            'Rectorado suscribió el convenio y remitió el convenio firmado a OCRI.',
            {
              actorUserId: userId,
              strict: true,
              extraData: {
                rectorate_decision: 'APPROVED',
                rectorate_decision_at: now,
                ...(options?.rectorate_oficio_number
                  ? {
                      rectorate_oficio_number:
                        options.rectorate_oficio_number.trim(),
                    }
                  : {}),
              },
              metadata: JSON.parse(
                JSON.stringify({
                  decision,
                  rectorate_oficio_number:
                    options?.rectorate_oficio_number ?? null,
                }),
              ) as Record<string, unknown>,
            },
          );
        } else {
          await this.applyTransition(
            tx,
            BigInt(agreementId),
            'NO_SUSCRITO',
            'CONVENIO_NO_SUSCRITO',
            `Rectorado determinó no suscribir el convenio. ${options?.notificationMessage?.trim()}`.trim(),
            {
              actorUserId: userId,
              strict: true,
              extraData: {
                rectorate_decision: 'REJECTED',
                rectorate_decision_at: now,
                notified_solicitante_at: now,
                validity_status: 'PENDIENTE',
              },
              metadata: JSON.parse(
                JSON.stringify({
                  decision,
                  notification_message: options?.notificationMessage ?? null,
                }),
              ) as Record<string, unknown>,
            },
          );

          await this.logEvent(
            BigInt(agreementId),
            'SOLICITANTE_NOTIFICADO',
            'Se notificó la decisión a la Entidad Solicitante. El proceso concluye.',
            { actorUserId: userId },
            'ETAPA_2_REGISTRO',
            tx,
          );
        }

        if (file && relPath) {
          await this.persistUploadedDocument(tx, file, relPath, {
            agreementId: BigInt(agreementId),
            code:
              decision === 'APPROVED'
                ? 'CONVENIO_FIRMADO'
                : 'NOTIFICACION_RECHAZO',
            direction: decision === 'APPROVED' ? 'ENTRADA' : 'SALIDA',
            stage: 'ETAPA_2_REGISTRO',
            userId,
            now,
          });
        }
      },
      { maxWait: 10000, timeout: 30000 },
    );

    return serializeBigInt({
      agreement_id: agreementId,
      process_status: decision === 'APPROVED' ? 'SUSCRITO' : 'NO_SUSCRITO',
      rectorate_decision: decision,
      notified_solicitante_at:
        decision === 'REJECTED' ? now.toISOString() : null,
    });
  }

  // ─── E2 · Publicación ──────────────────────────────────────────────────────

  async publish(agreementId: number, file?: UploadFile, userId?: number) {
    const agreement = await this.getAgreementOrThrow(agreementId);

    if (agreement.process_status !== 'REGISTRADO') {
      throw new BadRequestException(
        `La publicación exige estado REGISTRADO. Estado actual: ${agreement.process_status}`,
      );
    }

    const now = new Date();

    await this.withStoredFile(
      file,
      agreement,
      async (tx, relPath) => {
        await this.applyTransition(
          tx,
          BigInt(agreementId),
          'PUBLICADO',
          'CONVENIO_PUBLICADO',
          'OCRI gestionó la publicación del convenio suscrito.',
          {
            actorUserId: userId,
            strict: true,
            extraData: { published_at: now },
          },
        );

        if (file && relPath) {
          await this.persistUploadedDocument(tx, file, relPath, {
            agreementId: BigInt(agreementId),
            code: 'PUBLICACION',
            fallbackName: 'Publicación del Convenio',
            direction: 'INTERNO',
            stage: 'ETAPA_2_REGISTRO',
            userId,
            now,
          });
        }
      },
      { maxWait: 10000, timeout: 30000 },
    );

    return serializeBigInt({ agreement_id: agreementId, published_at: now });
  }

  // ─── E2 fin · Registro del convenio ────────────────────────────────────────

  /**
   * Registro institucional del convenio: verifica oficio de Rectorado,
   * convenio firmado escaneado, vigencia y responsables. Activa el semáforo.
   */
  async registerAgreement(
    agreementId: number,
    data: {
      resolution_number: string;
      start_date: string;
      end_date: string;
      observations?: string;
      responsables: Array<{
        name: string;
        role?: string;
        side?: 'UNCP' | 'CONTRAPARTE';
        email?: string;
        phone?: string;
      }>;
    },
    file: UploadFile | undefined,
    userId?: number,
  ) {
    const agreement = await this.getAgreementOrThrow(agreementId);

    if (agreement.process_status !== 'SUSCRITO') {
      throw new BadRequestException(
        `El registro exige estado SUSCRITO. Estado actual: ${agreement.process_status}`,
      );
    }

    // El código del convenio se establece recién en el registro formal (E2)
    // y se persiste en `tramite_code` y `resolution_number` (como los registros
    // históricos). Todos los archivos de Etapa 1 guardados en
    // `propuestas/{año}/propuesta-{id}/` se reubican a `{año}/{código}/` y se
    // elimina la carpeta temporal de la propuesta en S3.
    const rawCode = data.resolution_number?.trim()
      ? data.resolution_number
      : agreement.tramite_code || '';
    const effectiveResolution = normalizeAgreementCode(rawCode);

    if (!effectiveResolution) {
      throw new BadRequestException(
        'El código / número de resolución es obligatorio para registrar el convenio.',
      );
    }

    // Valida formato para carpeta S3 antes de tocar el bucket.
    const targetDir = agreementDir(
      effectiveResolution,
      agreement.created_at,
      agreement.id,
    );

    if (!data.start_date || !data.end_date) {
      throw new BadRequestException(
        'La vigencia (fecha de inicio y fin) es obligatoria para registrar el convenio.',
      );
    }

    const startDate = toUtcDateOnly(data.start_date);
    const endDate = toUtcDateOnly(data.end_date);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      throw new BadRequestException(
        'La vigencia debe contener fechas válidas.',
      );
    }
    if (endDate < startDate) {
      throw new BadRequestException(
        'La fecha de fin no puede ser anterior a la fecha de inicio.',
      );
    }

    if (!file) {
      throw new BadRequestException(
        'Debe adjuntar el convenio firmado y escaneado para efectuar el registro.',
      );
    }

    const signedExt = extname(
      normalizeUploadName(file.originalname),
    ).toLowerCase();
    if (!DOC_TYPE_EXTENSIONS.CONVENIO_FIRMADO.has(signedExt)) {
      throw new BadRequestException(
        `El Convenio Firmado Escaneado solo admite archivos .pdf (recibido: ${signedExt || 'sin extensión'}).`,
      );
    }

    if (!data.responsables?.length) {
      throw new BadRequestException(
        'Debe registrar al menos un responsable del convenio.',
      );
    }

    // Pre-chequeo de unicidad antes de copiar o subir objetos en S3.
    const preDuplicated = await this.prisma.agreements.findFirst({
      where: {
        OR: [
          { resolution_number: effectiveResolution },
          { tramite_code: effectiveResolution },
        ],
        NOT: { id: BigInt(agreementId) },
      },
      select: { id: true },
    });
    if (preDuplicated) {
      throw new ConflictException(
        `El código ${effectiveResolution} ya está asociado al trámite #${Number(preDuplicated.id)}.`,
      );
    }

    const existingDocsForPrefix = await this.prisma.documents.findMany({
      where: { agreement_id: BigInt(agreementId) },
      select: { id: true, file_path: true },
    });
    // Soporta `propuestas/{año}/propuesta-{id}/`, el nuevo prefijo temporal
    // `tmp/{año}/{uuid}/` y el prefijo anterior `propuestas/{año}/tmp-{uuid}/`.
    const proposalByIdRe = new RegExp(
      `^(propuestas/\\d{4}/propuesta-${String(agreement.id)})/`,
    );
    const detectedDirs = new Set<string>();
    for (const doc of existingDocsForPrefix) {
      const match =
        matchTempProposalPrefix(doc.file_path) ??
        doc.file_path.match(proposalByIdRe)?.[1] ??
        null;
      if (match && match !== targetDir) {
        detectedDirs.add(match);
      }
    }
    const defaultProposalDir = proposalDir(agreement.id, agreement.created_at);
    if (detectedDirs.size === 0 && defaultProposalDir !== targetDir) {
      detectedDirs.add(defaultProposalDir);
    }
    const oldProposalDirs = [...detectedDirs];
    const shouldRelocateProposal = oldProposalDirs.length > 0;
    const movedDocs: Array<{
      id: bigint;
      oldPath: string;
      newPath: string;
      oldPrefixWithSlash: string;
      renamed: boolean;
    }> = [];

    const purgeRelPathsBestEffort = async (
      paths: string[],
      contextLabel: string,
    ): Promise<void> => {
      if (paths.length === 0) return;
      if (typeof this.storage.removeManyRel === 'function') {
        const { failed } = await this.storage.removeManyRel(paths);
        if (failed.length > 0) {
          this.logger?.warn?.(
            `${contextLabel}: ${failed.length} objeto(s) no pudieron eliminarse en S3 (${failed.map((f) => f.path).join(', ')})`,
          );
        }
        return;
      }
      await runWithConcurrency(paths, S3_MAX_CONCURRENCY, async (relPath) => {
        try {
          await this.storage.removeRel(relPath);
        } catch (err) {
          this.logger?.warn?.(
            `${contextLabel}: no se pudo eliminar ${relPath}: ${err}`,
          );
        }
      });
    };

    if (shouldRelocateProposal) {
      const plannedMoves: Array<{
        id: bigint;
        oldPath: string;
        newPath: string;
        oldPrefixWithSlash: string;
        renamed: boolean;
      }> = [];
      // Desambigua colisiones intra-lote (p. ej. mismo nombre en tmp-{uuid}/
      // y en propuesta-{id}/) antes de copiar, evitando sobrescritura silenciosa.
      const usedDestPaths = new Set<string>();
      for (const doc of existingDocsForPrefix) {
        const matchedDir = oldProposalDirs.find((dir) =>
          doc.file_path.startsWith(`${dir}/`),
        );
        if (!matchedDir) continue;
        const oldPrefixWithSlash = `${matchedDir}/`;
        const baseNewPath = `${targetDir}/${doc.file_path.slice(oldPrefixWithSlash.length)}`;
        let finalNewPath = baseNewPath;
        let renamed = false;
        if (usedDestPaths.has(finalNewPath)) {
          finalNewPath = disambiguateDestPath(baseNewPath, usedDestPaths);
          renamed = true;
        }
        usedDestPaths.add(finalNewPath);
        plannedMoves.push({
          id: doc.id,
          oldPath: doc.file_path,
          newPath: finalNewPath,
          oldPrefixWithSlash,
          renamed,
        });
      }

      if (
        typeof this.storage.exists === 'function' &&
        plannedMoves.length > 0
      ) {
        const existsResults = await runWithConcurrency(
          plannedMoves,
          S3_MAX_CONCURRENCY,
          async (item) => ({
            path: item.newPath,
            exists: await this.storage.exists(item.newPath),
          }),
          { stopOnError: true },
        );
        for (const res of existsResults) {
          if (!res) continue;
          if (res.status === 'rejected') {
            throw res.reason instanceof Error
              ? res.reason
              : new Error(
                  typeof res.reason === 'string'
                    ? res.reason
                    : 'Error al verificar destino en S3',
                );
          }
          if (res.value.exists) {
            throw new ConflictException(
              `Ya existe un archivo en el destino S3 para el código ${effectiveResolution}.`,
            );
          }
        }
      }

      if (plannedMoves.length > 0) {
        const copyResults = await runWithConcurrency(
          plannedMoves,
          S3_MAX_CONCURRENCY,
          async (item) => {
            await this.storage.copyRel(item.oldPath, item.newPath);
            return item;
          },
          { stopOnError: true },
        );

        let firstCopyError: unknown = null;
        for (const res of copyResults) {
          if (!res) continue;
          if (res.status === 'fulfilled') {
            movedDocs.push(res.value);
          } else if (firstCopyError === null) {
            firstCopyError = res.reason;
          }
        }

        if (firstCopyError !== null) {
          await purgeRelPathsBestEffort(
            movedDocs.map((m) => m.newPath),
            'Rollback CopyObject en registerAgreement',
          );
          throw firstCopyError instanceof Error
            ? firstCopyError
            : new Error(
                typeof firstCopyError === 'string'
                  ? firstCopyError
                  : 'Error al copiar objeto en S3',
              );
        }
      }
    }

    const now = new Date();
    const initialValidity =
      toUtcDateOnly(endDate) < utcToday() ? 'VENCIDO' : 'VIGENTE';
    let priorSignedDocs: Array<{ id: bigint; file_path: string }> = [];
    let savedSignedPath: string | null = null;

    await this.withStoredFile(
      file,
      {
        id: agreement.id,
        tramite_code: effectiveResolution,
        created_at: agreement.created_at,
      },
      async (tx, relPath) => {
        savedSignedPath = relPath ?? null;
        // Código/resolución única (chequeo transaccional contra carreras)
        const duplicated = await tx.agreements.findFirst({
          where: {
            OR: [
              { resolution_number: effectiveResolution },
              { tramite_code: effectiveResolution },
            ],
            NOT: { id: BigInt(agreementId) },
          },
        });
        if (duplicated) {
          throw new ConflictException(
            `El código ${effectiveResolution} ya está asociado al trámite #${Number(duplicated.id)}.`,
          );
        }

        await this.applyTransition(
          tx,
          BigInt(agreementId),
          'REGISTRADO',
          'CONVENIO_REGISTRADO',
          'Convenio registrado formalmente: resolución, vigencia y responsables verificados. Documentación organizada en el repositorio institucional.',
          {
            actorUserId: userId,
            strict: true,
            extraData: {
              tramite_code: effectiveResolution,
              resolution_number: effectiveResolution,
              start_date: startDate,
              end_date: endDate,
              validity_status: initialValidity,
              registered_at: now,
              ...(data.observations?.trim()
                ? { observations: data.observations.trim() }
                : {}),
            },
            metadata: JSON.parse(
              JSON.stringify({
                tramite_code: effectiveResolution,
                resolution_number: effectiveResolution,
                start_date: data.start_date,
                end_date: data.end_date,
                responsables_count: data.responsables.length,
              }),
            ) as Record<string, unknown>,
          },
        );

        if (shouldRelocateProposal) {
          const unmovedCount = await tx.documents.count({
            where: {
              agreement_id: BigInt(agreementId),
              id: { notIn: movedDocs.map((d) => d.id) },
              OR: oldProposalDirs.map((dir) => ({
                file_path: { startsWith: `${dir}/` },
              })),
            },
          });
          if (unmovedCount > 0) {
            throw new ConflictException(
              'Se incorporaron documentos a la propuesta durante el registro. Reintente la operación.',
            );
          }
        }

        if (movedDocs.length > 0) {
          const targetPrefixWithSlash = `${targetDir}/`;
          const groupedByPrefix = new Map<string, bigint[]>();
          const renamedMoves: typeof movedDocs = [];
          for (const moved of movedDocs) {
            if (moved.renamed) {
              renamedMoves.push(moved);
              continue;
            }
            const list = groupedByPrefix.get(moved.oldPrefixWithSlash) ?? [];
            list.push(moved.id);
            groupedByPrefix.set(moved.oldPrefixWithSlash, list);
          }
          for (const [oldPrefix, movedIds] of groupedByPrefix.entries()) {
            await tx.$executeRaw`
              UPDATE documents
              SET file_path = CONCAT(${targetPrefixWithSlash}, SUBSTRING(file_path, ${oldPrefix.length + 1})),
                  updated_at = ${now}
              WHERE agreement_id = ${BigInt(agreementId)}
                AND id IN (${Prisma.join(movedIds)})
            `;
          }
          for (const moved of renamedMoves) {
            await tx.documents.update({
              where: { id: moved.id },
              data: { file_path: moved.newPath, updated_at: now },
            });
          }
        }

        priorSignedDocs = await tx.documents.findMany({
          where: {
            agreement_id: BigInt(agreementId),
            document_types: { code: 'CONVENIO_FIRMADO' },
          },
          select: { id: true, file_path: true },
        });
        if (priorSignedDocs.length > 0) {
          await tx.documents.deleteMany({
            where: { id: { in: priorSignedDocs.map((d) => d.id) } },
          });
        }

        await tx.agreement_responsables.deleteMany({
          where: { agreement_id: BigInt(agreementId) },
        });

        if (data.responsables.length > 0) {
          await tx.agreement_responsables.createMany({
            data: data.responsables.map((r) => ({
              agreement_id: BigInt(agreementId),
              name: r.name.trim(),
              role: r.role?.trim() || null,
              side: (r.side ?? 'UNCP') as never,
              email: r.email?.trim() || null,
              phone: r.phone?.trim() || null,
              created_at: now,
              updated_at: now,
            })),
          });
        }

        if (file && relPath) {
          await this.persistUploadedDocument(tx, file, relPath, {
            agreementId: BigInt(agreementId),
            code: 'CONVENIO_FIRMADO',
            name: 'Convenio Firmado Escaneado',
            direction: 'ENTRADA',
            stage: 'ETAPA_2_REGISTRO',
            userId,
            now,
          });
        }

        // ─── E3 Auto-generación de Entregables según fórmula ───
        // Fórmula: Informes Semestrales = Duración en Años * 2 + 1 Informe Final obligatorio al cierre.
        const durationYears =
          (endDate.getTime() - startDate.getTime()) /
          (1000 * 60 * 60 * 24 * 365.25);
        const numSemestrales = Math.min(
          Math.max(0, Math.round(durationYears * 2)),
          40,
        );

        const deliverablesToCreate: Prisma.deliverablesCreateManyInput[] = [
          {
            agreement_id: BigInt(agreementId),
            type: 'PLAN_DE_TRABAJO',
            title: 'Plan de Trabajo',
            status: 'SOLICITADO',
            period: 'Inicial',
            requested_at: now,
          },
          ...Array.from({ length: numSemestrales }, (_, idx) => ({
            agreement_id: BigInt(agreementId),
            type: 'INFORME_SEMESTRAL' as const,
            title: `Informe Semestral ${idx + 1}`,
            status: 'SOLICITADO' as const,
            period: `Semestre ${idx + 1}`,
            requested_at: now,
          })),
          {
            agreement_id: BigInt(agreementId),
            type: 'INFORME_FINAL',
            title: 'Informe Final de Cierre',
            status: 'SOLICITADO',
            period: 'Final',
            requested_at: now,
          },
        ];

        await tx.deliverables.createMany({
          data: deliverablesToCreate,
        });
      },
      { maxWait: 10000, timeout: 30000 },
    ).catch(async (error) => {
      // Si falló la transacción, purgar las copias recién creadas en {año}/{código}/
      // en lote para conservar intacta la carpeta original de la propuesta.
      await purgeRelPathsBestEffort(
        movedDocs.map((c) => c.newPath),
        'Rollback transacción en registerAgreement',
      );
      // Carrera simultánea: la BD cortó por restricción @unique de código/resolución.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          `El código ${effectiveResolution} ya está registrado en otro convenio.`,
        );
      }
      throw error;
    });

    // Purga cualquier CONVENIO_FIRMADO previo (subido en decisión de Rectorado).
    await purgeRelPathsBestEffort(
      priorSignedDocs
        .map((prev) => prev.file_path)
        .filter((p): p is string => Boolean(p) && p !== savedSignedPath),
      'Purga de CONVENIO_FIRMADO previo',
    );

    // Tras el commit exitoso, purgar cada prefijo temporal/de propuesta
    // solo si no queda ningún documento apuntando a esa carpeta; de lo contrario,
    // eliminar en lote únicamente los objetos movidos.
    if (shouldRelocateProposal) {
      for (const oldDir of oldProposalDirs) {
        const oldPrefixWithSlash = `${oldDir}/`;
        const remainingAtOldPrefix = await this.prisma.documents.count({
          where: {
            agreement_id: BigInt(agreementId),
            file_path: { startsWith: oldPrefixWithSlash },
          },
        });
        if (
          remainingAtOldPrefix === 0 &&
          typeof this.storage.removePrefix === 'function'
        ) {
          try {
            await this.storage.removePrefix(oldDir);
          } catch (err) {
            this.logger?.warn?.(
              `No se pudo purgar la carpeta de propuesta ${oldDir}: ${err}`,
            );
          }
        } else {
          await purgeRelPathsBestEffort(
            movedDocs
              .filter((m) => m.oldPrefixWithSlash === oldPrefixWithSlash)
              .map((m) => m.oldPath),
            `Purga de objetos antiguos en ${oldDir}`,
          );
        }
      }
    }

    return serializeBigInt({
      agreement_id: agreementId,
      tramite_code: effectiveResolution,
      resolution_number: effectiveResolution,
      process_status: 'REGISTRADO',
      validity_status: initialValidity,
      registered_at: now.toISOString(),
    });
  }

  // ─── E2 · Suspensión / rescisión administrativa del convenio ───────────────

  async setValidityStatus(
    agreementId: number,
    validity: 'VIGENTE' | 'SUSPENDIDO' | 'RESCINDIDO' | 'VENCIDO',
    reason: string | undefined,
    userId?: number,
  ) {
    const agreement = await this.getAgreementOrThrow(agreementId);

    if (
      ![
        'REGISTRADO',
        'PUBLICADO',
        'EN_SEGUIMIENTO',
        'SEGUIMIENTO_CONCLUIDO',
      ].includes(agreement.process_status)
    ) {
      throw new BadRequestException(
        'La vigencia solo se administra sobre convenios registrados.',
      );
    }

    const today = utcToday();
    const endDateOnly = agreement.end_date
      ? toUtcDateOnly(agreement.end_date)
      : null;

    if (validity === 'VENCIDO' && (!endDateOnly || endDateOnly >= today)) {
      throw new BadRequestException(
        'Solo se puede marcar como Vencido un convenio cuya fecha de fin ya venció. Para cierres anticipados utilice Suspendido o Rescindido.',
      );
    }
    if (validity === 'VIGENTE' && endDateOnly && endDateOnly < today) {
      throw new BadRequestException(
        'No se puede marcar como Vigente un convenio con fecha de fin vencida. Actualice la fecha de fin o registre una adenda de prórroga.',
      );
    }

    await this.prisma.$transaction(
      async (tx) => {
        await tx.agreements.update({
          where: { id: BigInt(agreementId) },
          data: { validity_status: validity as never, updated_at: new Date() },
        });

        await this.logEvent(
          BigInt(agreementId),
          `VIGENCIA_${validity}`,
          `Vigencia actualizada a ${validity}.${reason ? ` Motivo: ${reason.trim()}` : ''}`,
          { actorUserId: userId, toValue: validity },
          agreement.stage,
          tx,
        );
      },
      { maxWait: 10000, timeout: 30000 },
    );

    return serializeBigInt({
      agreement_id: agreementId,
      validity_status: validity,
    });
  }
}

/**
 * Desambigua una ruta relativa destino contra un conjunto de rutas ya asignadas
 * en el mismo lote (p. ej. `2026/001-2026/anexo.pdf` -> `2026/001-2026/anexo(1).pdf`).
 */
function disambiguateDestPath(basePath: string, used: Set<string>): string {
  const slash = basePath.lastIndexOf('/');
  const dir = slash >= 0 ? basePath.slice(0, slash) : '';
  const filename = slash >= 0 ? basePath.slice(slash + 1) : basePath;
  const dot = filename.lastIndexOf('.');
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  const ext = dot > 0 ? filename.slice(dot) : '';

  for (let counter = 1; counter < 1000; counter += 1) {
    const candidate = dir
      ? `${dir}/${stem}(${counter})${ext}`
      : `${stem}(${counter})${ext}`;
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `No se pudo desambiguar la ruta destino "${basePath}" (1000 colisiones en el mismo lote).`,
  );
}
