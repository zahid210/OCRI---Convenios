import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import * as path from 'path';
import { PrismaService } from '../prisma/prisma.service';
import { AuditActor, AuditService } from '../audit/audit.service';
import {
  UploadFile,
  currentLimaYear,
  DOC_TYPE_EXTENSIONS,
  normalizeAgreementCode,
  normalizeUploadName,
  proposalDir,
  storeUploadedDocument,
} from '../common/uploads.config';
import {
  CONVENTION_STATUSES,
  deriveTemporalStatus,
  REQUIRED_DOCS_TO_SEND_TO_RECTORADO,
  serializeBigInt,
  ProcessStatus,
  PROPOSAL_STATUSES,
  toUtcDateOnly,
  utcToday,
} from '../common/process.constants';
import { CreateAgreementDto } from './dto/create-agreement.dto';
import { UpdateAgreementDto } from './dto/update-agreement.dto';
import { FilterAgreementsDto } from './dto/filter-agreements.dto';
import { StorageService } from '../common/storage/storage.service';
import {
  isRestrictedRole,
  isVisibleToRestricted,
  redactAgreementForViewer,
  restrictStatusList,
} from '../common/visibility';

const agreementIncludes: Prisma.agreementsInclude = {
  institutions: true,
  agreement_types: true,
};

const AGREEMENT_LIST_BASE_SELECT = {
  id: true,
  tramite_code: true,
  title: true,
  name: true,
  institution_id: true,
  agreement_type_id: true,
  resolution_number: true,
  start_date: true,
  end_date: true,
  process_status: true,
  validity_status: true,
  stage: true,
  rectorate_decision: true,
  rectorate_decision_at: true,
  notified_solicitante_at: true,
  published_at: true,
  registered_at: true,
  monitoring_concluded_at: true,
  created_at: true,
  updated_at: true,
  institutions: {
    select: {
      id: true,
      name: true,
      country: true,
      type: true,
    },
  },
  agreement_types: {
    select: {
      id: true,
      name: true,
    },
  },
} satisfies Prisma.agreementsSelect;

const AGREEMENT_LIST_INTERNAL_SELECT = {
  applicant_name: true,
  applicant_email: true,
  applicant_unit: true,
  rectorate_oficio_number: true,
} satisfies Prisma.agreementsSelect;

@Injectable()
export class AgreementsService {
  private readonly logger = new Logger(AgreementsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  /**
   * Purga best-effort de los objetos de un conjunto de documentos. Nunca lanza:
   * un objeto inaccesible (red/permiso) no debe impedir el borrado de la fila.
   * Devuelve las rutas que no se pudieron eliminar para trazabilidad.
   */
  private async purgeFiles(paths: (string | null)[]): Promise<string[]> {
    const cleanPaths = paths.filter((p): p is string => Boolean(p));
    if (cleanPaths.length === 0) return [];
    if (typeof this.storage.removeManyRel === 'function') {
      const { failed } = await this.storage.removeManyRel(cleanPaths);
      return failed.map((f) => f.path);
    }
    const failed: string[] = [];
    for (const relPath of cleanPaths) {
      try {
        await this.storage.removeRel(relPath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        failed.push(relPath);
      }
    }
    return failed;
  }

  // ─── E1: OCRI registra la solicitud derivada por Rectorado ────────────────
  async create(
    dto: CreateAgreementDto,
    files?: {
      dictamen?: UploadFile[];
      documentos_origen?: UploadFile[];
    },
    actor?: AuditActor,
  ) {
    const now = new Date();

    // Vigencia coherente (B6-6): si se informan ambas fechas, el fin no puede
    // ser anterior al inicio. Se valida antes de subir nada a OBS.
    const startDate = dto.start_date ? new Date(dto.start_date) : null;
    const endDate = dto.end_date ? new Date(dto.end_date) : null;
    if (
      (startDate && Number.isNaN(startDate.getTime())) ||
      (endDate && Number.isNaN(endDate.getTime()))
    ) {
      throw new BadRequestException(
        'La vigencia debe contener fechas válidas.',
      );
    }
    if (startDate && endDate && endDate < startDate) {
      throw new BadRequestException(
        'La fecha de fin no puede ser anterior a la fecha de inicio.',
      );
    }

    // Validar extensión del dictamen antes de crear el registro en BD.
    const dictamenFile = files?.dictamen?.[0];
    if (dictamenFile) {
      const dictamenExt = path
        .extname(normalizeUploadName(dictamenFile.originalname))
        .toLowerCase();
      if (!DOC_TYPE_EXTENSIONS.DICTAMEN.has(dictamenExt)) {
        throw new BadRequestException(
          `El Dictamen debe adjuntarse en formato .pdf. Archivo recibido: ${dictamenExt || '(sin extensión)'}`,
        );
      }
    }

    // La propuesta nace SIN código (tramite_code = null, resolution_number = null):
    // el código oficial del convenio se establece recién en Etapa 2 al registrarlo
    // formalmente, evitando que una propuesta rechazada bloquee un código único.
    // Los archivos se suben primero a un prefijo temporal único en S3 y luego
    // UNA única transacción crea `agreements` + `documents` + `process_events`,
    // eliminando cualquier posibilidad de propuesta huérfana si algo falla.
    const docSpecs: Array<{
      file?: UploadFile;
      code: string;
      fallbackName: string;
      relPath?: string;
    }> = [
      {
        file: files?.dictamen?.[0],
        code: 'DICTAMEN',
        fallbackName: 'Dictamen',
      },
      ...(files?.documentos_origen ?? []).map((file) => ({
        file,
        code: 'DOCUMENTO_DE_ORIGEN',
        fallbackName: 'Documento de Origen',
      })),
    ];

    const tempProposalDir = `propuestas/${currentLimaYear(now)}/tmp-${randomUUID()}`;
    const uploadedPaths: string[] = [];
    let agr: Prisma.agreementsGetPayload<{ include: typeof agreementIncludes }>;

    try {
      for (const spec of docSpecs) {
        if (!spec.file) continue;
        spec.relPath = await storeUploadedDocument(
          this.storage,
          spec.file,
          null,
          now,
          { customDir: tempProposalDir },
        );
        uploadedPaths.push(spec.relPath);
      }

      const readySpecs = docSpecs.filter(
        (spec): spec is typeof spec & { file: UploadFile; relPath: string } =>
          Boolean(spec.file && spec.relPath),
      );

      agr = await this.prisma.$transaction(
        async (tx) => {
          const created = await tx.agreements.create({
            data: {
              tramite_code: null,
              title: dto.title.trim().toUpperCase(),
              name: dto.name?.trim() || null,
              applicant_name: dto.applicant_name?.trim() || null,
              applicant_email: dto.applicant_email?.trim() || null,
              applicant_unit: dto.applicant_unit?.trim() || null,
              rectorate_oficio_number:
                dto.rectorate_oficio_number?.trim() || null,
              resolution_number: null,
              start_date: startDate ? toUtcDateOnly(startDate) : null,
              end_date: endDate ? toUtcDateOnly(endDate) : null,
              observations: dto.observations?.trim() || null,
              process_status: 'RECEPCIONADA',
              validity_status: 'PENDIENTE',
              stage: 'ETAPA_1_PROPUESTA',
              institutions: { connect: { id: BigInt(dto.institution_id) } },
              agreement_types: {
                connect: { id: BigInt(dto.agreement_type_id) },
              },
            },
            include: agreementIncludes,
          });

          if (readySpecs.length > 0) {
            const uniqueCodes = [...new Set(readySpecs.map((s) => s.code))];
            const docTypes = await tx.document_types.findMany({
              where: { code: { in: uniqueCodes } },
              select: { id: true, code: true, name: true },
            });
            const docTypeByCode = new Map(docTypes.map((dt) => [dt.code, dt]));

            await tx.documents.createMany({
              data: readySpecs.map((spec) => {
                const docType = docTypeByCode.get(spec.code);
                return this.buildDocumentData(created.id, spec.file, {
                  name: docType?.name ?? spec.fallbackName,
                  filePath: spec.relPath,
                  documentTypeId: docType?.id ?? null,
                  direction: 'ENTRADA',
                  stage: 'ETAPA_1_PROPUESTA',
                  uploadedById: actor?.id ?? null,
                });
              }),
            });
          }

          await tx.process_events.create({
            data: {
              agreement_id: created.id,
              event_type: 'SOLICITUD_RECEPCIONADA',
              description: `OCRI recibió de Rectorado la solicitud de propuesta de convenio${dto.rectorate_oficio_number ? ` (Dictamen ${dto.rectorate_oficio_number})` : ''}. Inicia evaluación técnica.`,
              actor_user_id: actor?.id != null ? BigInt(actor.id) : null,
              to_value: 'RECEPCIONADA',
              stage: 'ETAPA_1_PROPUESTA',
              metadata: JSON.parse(
                JSON.stringify({
                  applicant_name: dto.applicant_name ?? null,
                  has_dictamen: Boolean(files?.dictamen?.[0]),
                  documentos_origen_count:
                    files?.documentos_origen?.length ?? 0,
                }),
              ) as Prisma.InputJsonValue,
              occurred_at: now,
            },
          });

          return created;
        },
        { maxWait: 10_000, timeout: 30_000 },
      );
    } catch (error) {
      // Limpieza best-effort de los objetos subidos al prefijo temporal si falla
      // la subida o la transacción; la BD revierte automáticamente el acuerdo.
      if (uploadedPaths.length > 0) {
        await this.purgeFiles(uploadedPaths);
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          throw new ConflictException(
            'El código de resolución ya está registrado en otro convenio.',
          );
        }
        if (error.code === 'P2025') {
          throw new NotFoundException(
            'La institución o tipo de convenio seleccionado no existe.',
          );
        }
      }
      throw error;
    }

    return serializeBigInt<typeof agr>(agr);
  }

  private buildDocumentData(
    agreementId: bigint,
    file: UploadFile,
    opts: {
      name: string;
      filePath: string;
      documentTypeId: bigint | null;
      direction: 'ENTRADA' | 'SALIDA' | 'INTERNO';
      stage?: string;
      opinionRequestId?: bigint | null;
      deliverableId?: bigint | null;
      uploadedById?: number | null;
    },
  ): Prisma.documentsCreateManyInput {
    const originalName = normalizeUploadName(file.originalname);
    const ext = path.extname(originalName).slice(0, 10) || undefined;
    const now = new Date();
    return {
      agreement_id: agreementId,
      name: opts.name,
      file_path: opts.filePath,
      original_name: originalName,
      extension: ext,
      document_type_id: opts.documentTypeId ?? null,
      direction: opts.direction,
      stage: (opts.stage ?? undefined) as never,
      opinion_request_id: opts.opinionRequestId ?? null,
      deliverable_id: opts.deliverableId ?? null,
      uploaded_by_id:
        opts.uploadedById != null ? BigInt(opts.uploadedById) : null,
      created_at: now,
      updated_at: now,
    };
  }

  // ─── Consultas ─────────────────────────────────────────────────────────────

  async findAll(filters: FilterAgreementsDto, role?: string) {
    const page = Math.min(
      500,
      Math.max(1, Math.trunc(Number(filters.page)) || 1),
    );
    const perPage = Math.min(
      100,
      Math.max(1, Math.trunc(Number(filters.per_page)) || 10),
    );
    const skip = (page - 1) * perPage;

    const where: Prisma.agreementsWhereInput = {};

    if (filters.search) {
      const searchTerm = filters.search.trim();
      where.OR = [
        { title: { contains: searchTerm } },
        { name: { contains: searchTerm } },
        { tramite_code: { contains: searchTerm } },
        { resolution_number: { contains: searchTerm } },
        { institutions: { name: { contains: searchTerm } } },
        { institutions: { country: { contains: searchTerm } } },
      ];
    }

    if (filters.scope === 'tramite') {
      // Propuestas: iniciativas en evaluación, armado de expediente o esperando firma de Rectorado
      where.process_status = { in: PROPOSAL_STATUSES };
    } else if (filters.scope === 'convenios') {
      // Convenios formalizados (post-suscripción): misma población que el directorio /convenios
      where.process_status = { in: CONVENTION_STATUSES };
    } else if (filters.scope === 'en_registro') {
      // Convenios en registro: convenios formalizados tras suscripción de Rectorado
      where.process_status = {
        in: ['SUSCRITO', 'REGISTRADO', 'PUBLICADO'],
      };
    } else if (filters.scope === 'registrados') {
      // Etapa 3 · Seguimiento: convenios publicados ya en gestión de entregables
      where.process_status = {
        in: ['EN_SEGUIMIENTO', 'SEGUIMIENTO_CONCLUIDO'],
      };
    } else if (filters.process_status) {
      where.process_status = filters.process_status as ProcessStatus;
    }

    const restricted = isRestrictedRole(role);
    // El rol restringido (viewer) solo ve convenios formalizados; se intersecta
    // con cualquier filtro ya aplicado para no ampliar nunca su alcance.
    if (restricted) {
      where.process_status = {
        in: restrictStatusList(where.process_status) as ProcessStatus[],
      };
    }

    if (filters.institution_id) {
      where.institution_id = BigInt(filters.institution_id);
    }

    if (filters.agreement_type_id) {
      where.agreement_type_id = BigInt(filters.agreement_type_id);
    }

    // Select explícito (M3): nunca se trae `observations` (TEXT) en listados,
    // y para el rol `viewer` tampoco se consultan campos internos ni el conteo
    // de `opinion_requests` que antes se descartaban en memoria.
    const listSelect: Prisma.agreementsSelect = restricted
      ? {
          ...AGREEMENT_LIST_BASE_SELECT,
          _count: { select: { documents: true } },
        }
      : {
          ...AGREEMENT_LIST_BASE_SELECT,
          ...AGREEMENT_LIST_INTERNAL_SELECT,
          _count: { select: { opinion_requests: true, documents: true } },
        };

    const [total, data] = await Promise.all([
      this.prisma.agreements.count({ where }),
      this.prisma.agreements.findMany({
        where,
        skip,
        take: perPage,
        orderBy:
          filters.scope === 'convenios'
            ? [{ registered_at: 'desc' }, { id: 'desc' }]
            : { id: 'desc' },
        select: listSelect,
      }),
    ]);

    const dataWithStatus = data.map((a) => {
      const temporal = deriveTemporalStatus(a.end_date);
      const count = (
        a as { _count?: { documents?: number; opinion_requests?: number } }
      )._count;
      const base = restricted
        ? {
            ...redactAgreementForViewer(a),
            _count: {
              documents: count?.documents ?? 0,
              opinion_requests: 0,
            },
          }
        : a;
      return {
        ...base,
        temporal_status: temporal.temporal_status,
        days_remaining: temporal.days_remaining,
      };
    });

    return serializeBigInt<unknown>({
      data: dataWithStatus,
      meta: {
        total,
        page,
        per_page: perPage,
        last_page: Math.max(1, Math.ceil(total / perPage)),
      },
    });
  }

  async findOne(id: number, role?: string) {
    const agreement = await this.prisma.agreements.findUnique({
      where: { id: BigInt(id) },
      include: {
        ...agreementIncludes,
        responsables: { orderBy: [{ side: 'asc' }, { id: 'asc' }] },
      },
    });

    if (!agreement) {
      throw new NotFoundException(`Convenio con ID #${id} no encontrado`);
    }

    // El rol restringido no debe poder confirmar la existencia de propuestas ni
    // de convenios en trámite: se responde 404 igual que si no existiera.
    // Tampoco debe recibir PII ni datos internos de gestión.
    if (isRestrictedRole(role)) {
      if (!isVisibleToRestricted(agreement.process_status)) {
        throw new NotFoundException(`Convenio con ID #${id} no encontrado`);
      }
      return serializeBigInt<unknown>(redactAgreementForViewer(agreement));
    }

    return serializeBigInt<unknown>(agreement);
  }

  async update(id: number, dto: UpdateAgreementDto, actor?: AuditActor) {
    const agreementId = BigInt(id);

    const current = await this.prisma.agreements.findUnique({
      where: { id: agreementId },
    });

    if (!current) {
      throw new NotFoundException(`Convenio con ID #${id} no encontrado`);
    }

    const REGISTERED_LOCKED_STATUSES: ProcessStatus[] = [
      'REGISTRADO',
      'PUBLICADO',
      'EN_SEGUIMIENTO',
      'SEGUIMIENTO_CONCLUIDO',
    ];
    const touchesLockedAgreementFields =
      dto.title !== undefined ||
      dto.name !== undefined ||
      dto.resolution_number !== undefined ||
      dto.start_date !== undefined ||
      dto.end_date !== undefined ||
      dto.institution_id !== undefined ||
      dto.agreement_type_id !== undefined;

    if (
      REGISTERED_LOCKED_STATUSES.includes(current.process_status) &&
      touchesLockedAgreementFields
    ) {
      throw new BadRequestException(
        'Un convenio ya registrado no puede modificar sus datos ni fechas de vigencia; realice los cambios mediante una Adenda.',
      );
    }

    const data: Prisma.agreementsUpdateInput = {
      updated_at: new Date(),
    };

    if (dto.title !== undefined) data.title = dto.title.trim().toUpperCase();
    if (dto.name !== undefined) data.name = dto.name?.trim() || null;
    if (dto.applicant_name !== undefined)
      data.applicant_name = dto.applicant_name?.trim() || null;
    if (dto.applicant_email !== undefined)
      data.applicant_email = dto.applicant_email?.trim() || null;
    if (dto.applicant_unit !== undefined)
      data.applicant_unit = dto.applicant_unit?.trim() || null;
    if (dto.rectorate_oficio_number !== undefined)
      data.rectorate_oficio_number =
        dto.rectorate_oficio_number?.trim() || null;
    if (dto.resolution_number !== undefined) {
      const normalized = dto.resolution_number
        ? normalizeAgreementCode(dto.resolution_number)
        : '';
      data.resolution_number = normalized || null;
      // En convenios ya formalizados, `tramite_code` y `resolution_number`
      // comparten el código oficial para que Seguimiento, Reportes y
      // Notificaciones reflejen siempre la corrección.
      if (CONVENTION_STATUSES.includes(current.process_status)) {
        data.tramite_code = normalized || null;
      }
    }
    if (dto.start_date !== undefined)
      data.start_date = dto.start_date ? toUtcDateOnly(dto.start_date) : null;
    if (dto.end_date !== undefined)
      data.end_date = dto.end_date ? toUtcDateOnly(dto.end_date) : null;
    if (dto.observations !== undefined)
      data.observations = dto.observations?.trim() || null;
    if (dto.institution_id !== undefined)
      data.institutions = { connect: { id: BigInt(dto.institution_id) } };
    if (dto.agreement_type_id !== undefined)
      data.agreement_types = { connect: { id: BigInt(dto.agreement_type_id) } };

    // Vigencia coherente: se valida la fecha resultante (la nueva si viene, o
    // la actual si no se toca) para no dejar `end < start` ni fechas inválidas.
    const effectiveStart =
      dto.start_date !== undefined
        ? dto.start_date
          ? new Date(dto.start_date)
          : null
        : current.start_date;
    const effectiveEnd =
      dto.end_date !== undefined
        ? dto.end_date
          ? new Date(dto.end_date)
          : null
        : current.end_date;
    if (
      (effectiveStart && Number.isNaN(effectiveStart.getTime())) ||
      (effectiveEnd && Number.isNaN(effectiveEnd.getTime()))
    ) {
      throw new BadRequestException(
        'La vigencia debe contener fechas válidas.',
      );
    }
    if (effectiveStart && effectiveEnd && effectiveEnd < effectiveStart) {
      throw new BadRequestException(
        'La fecha de fin no puede ser anterior a la fecha de inicio.',
      );
    }

    if (
      dto.end_date !== undefined &&
      current.validity_status !== 'SUSPENDIDO' &&
      current.validity_status !== 'RESCINDIDO' &&
      current.validity_status !== 'PENDIENTE'
    ) {
      if (effectiveEnd === null) {
        data.validity_status = 'VIGENTE';
      } else {
        data.validity_status =
          toUtcDateOnly(effectiveEnd) < utcToday() ? 'VENCIDO' : 'VIGENTE';
      }
    }

    const newResolution =
      typeof data.resolution_number === 'string'
        ? data.resolution_number
        : (data.resolution_number?.set ?? null);

    try {
      // El chequeo de resolución duplicada y el update van en la misma
      // transacción para que dos PATCH concurrentes no pasen ambos el control
      // y choquen luego contra el índice único (evita la carrera B6-5).
      const updated = await this.prisma.$transaction(async (tx) => {
        if (newResolution) {
          const duplicated = await tx.agreements.findFirst({
            where: {
              OR: [
                { resolution_number: newResolution },
                { tramite_code: newResolution },
              ],
              NOT: { id: agreementId },
            },
            select: { id: true },
          });
          if (duplicated) {
            throw new ConflictException(
              `El código de resolución ${newResolution} ya está registrado en el convenio #${Number(duplicated.id)}.`,
            );
          }
        }

        const result = await tx.agreements.update({
          where: { id: agreementId },
          data,
          include: {
            ...agreementIncludes,
            responsables: true,
          },
        });

        await tx.process_events.create({
          data: {
            agreement_id: agreementId,
            event_type: 'CONVENIO_ACTUALIZADO',
            description: 'Se actualizaron los datos del convenio.',
            actor_user_id: actor?.id != null ? BigInt(actor.id) : null,
            stage: current.stage,
            occurred_at: new Date(),
          },
        });

        return result;
      });
      return serializeBigInt<unknown>(updated);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        throw new NotFoundException(`Convenio con ID #${id} no encontrado`);
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const target = Array.isArray(error.meta?.target)
          ? (error.meta.target as unknown[])
          : [];
        if (target.includes('tramite_code')) {
          throw new ConflictException(
            'El código de trámite ya está registrado en otro convenio.',
          );
        }
        throw new ConflictException(
          'El código de resolución ya está registrado en otro convenio.',
        );
      }
      throw error;
    }
  }

  async remove(id: number, actor?: AuditActor) {
    const agreementId = BigInt(id);

    const agreement = await this.prisma.agreements.findUnique({
      where: { id: agreementId },
      include: { documents: { select: { file_path: true } } },
    });

    if (!agreement) {
      throw new NotFoundException(`Convenio con ID #${id} no encontrado`);
    }

    const filePaths = agreement.documents.map((d) => d.file_path);
    const deletedInfo = {
      tramite_code: agreement.tramite_code,
      title: agreement.title,
    };

    try {
      // Primero se borra la fila (los documentos caen por cascada) y solo
      // después del commit se purgan los objetos en OBS: si el borrado en BD
      // falla, no se pierden archivos de un convenio que sigue existiendo.
      await this.prisma.agreements.delete({ where: { id: agreementId } });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        throw new NotFoundException(`Convenio con ID #${id} no encontrado`);
      }
      throw error;
    }

    await this.audit?.record({
      entity: 'agreements',
      entityId: id,
      action: 'DELETE',
      actor,
      description: `${deletedInfo.tramite_code ?? `Propuesta #${id}`} — ${deletedInfo.title}`,
      changes: {
        tramite_code: { before: deletedInfo.tramite_code, after: null },
        title: { before: deletedInfo.title, after: null },
      },
    });

    // Purga en OBS después del commit; best-effort (no revierte el borrado).
    const failed = await this.purgeFiles(filePaths);
    const prefixesToPurge = new Set<string>();
    const tempPrefixRe = /^(propuestas\/\d{4}\/tmp-[a-f0-9-]+)\//;
    for (const relPath of filePaths) {
      if (!relPath) continue;
      const m = relPath.match(tempPrefixRe);
      if (m?.[1]) prefixesToPurge.add(m[1]);
    }
    if (!deletedInfo.tramite_code) {
      prefixesToPurge.add(proposalDir(agreement.id, agreement.created_at));
    }
    if (typeof this.storage.removePrefix === 'function') {
      for (const prefixDir of prefixesToPurge) {
        try {
          await this.storage.removePrefix(prefixDir);
        } catch (err) {
          this.logger.warn(
            `Convenio #${id} eliminado, pero no se pudo purgar el prefijo ${prefixDir}: ${err}`,
          );
        }
      }
    }
    if (failed.length > 0) {
      this.logger.warn(
        `Convenio #${id} eliminado, pero ${failed.length} archivo(s) no se pudieron borrar de OBS: ${failed.join(', ')}`,
      );
    }

    return {
      message: `Trámite #${id} y sus archivos asociados eliminados correctamente`,
    };
  }

  async removeAgreementDocument(docId: number, actor?: AuditActor) {
    const doc = await this.prisma.documents.findUnique({
      where: { id: BigInt(docId) },
      include: {
        document_types: { select: { code: true } },
        agreements: { select: { process_status: true } },
      },
    });

    if (!doc) {
      throw new NotFoundException(`Documento con ID #${docId} no encontrado`);
    }

    const docCode = doc.document_types?.code ?? '';
    const status = doc.agreements?.process_status ?? '';
    const postRectoradoStatuses = new Set([
      'ENVIADO_A_RECTORADO',
      'NO_SUSCRITO',
      'SUSCRITO',
      'REGISTRADO',
      'PUBLICADO',
      'EN_SEGUIMIENTO',
      'SEGUIMIENTO_CONCLUIDO',
    ]);

    if (
      doc.opinion_request_id != null ||
      doc.deliverable_id != null ||
      doc.adenda_id != null ||
      docCode === 'DICTAMEN' ||
      docCode === 'CONVENIO_FIRMADO' ||
      docCode === 'ADENDA_FIRMADA' ||
      (postRectoradoStatuses.has(status) &&
        (REQUIRED_DOCS_TO_SEND_TO_RECTORADO as readonly string[]).includes(
          docCode,
        ))
    ) {
      throw new BadRequestException(
        'No se puede eliminar un documento estructural o vinculado a una etapa/entregable/adenda del proceso. Use "Reemplazar" si corresponde.',
      );
    }

    const filePath = doc.file_path;

    try {
      // Igual que en `remove`: la fila primero, OBS después del commit.
      await this.prisma.$transaction(async (tx) => {
        await tx.documents.delete({ where: { id: BigInt(docId) } });

        await tx.process_events.create({
          data: {
            agreement_id: doc.agreement_id,
            event_type: 'DOCUMENTO_ELIMINADO',
            description: `Se eliminó el documento "${doc.name}".`.slice(0, 500),
            actor_user_id: actor?.id != null ? BigInt(actor.id) : null,
            stage: doc.stage ?? undefined,
            occurred_at: new Date(),
          },
        });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        throw new NotFoundException(`Documento con ID #${docId} no encontrado`);
      }
      throw error;
    }

    const failed = await this.purgeFiles([filePath]);
    if (failed.length > 0) {
      this.logger.warn(
        `Documento #${docId} eliminado, pero no se pudo borrar de OBS: ${failed.join(', ')}`,
      );
    }

    return { message: `Documento #${docId} eliminado correctamente` };
  }

  async getInstitutionsLookup() {
    const data = await this.prisma.institutions.findMany({
      select: { id: true, name: true, country: true, type: true },
      orderBy: { name: 'asc' },
    });
    return serializeBigInt(data);
  }

  async getAgreementTypesLookup() {
    const data = await this.prisma.agreement_types.findMany({
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    return serializeBigInt(data);
  }

  /** Búsqueda liviana para el buscador del header. */
  async search(q?: string, role?: string) {
    const term = (q ?? '').trim();
    if (!term) return [];

    const where: Prisma.agreementsWhereInput = {
      OR: [
        { title: { contains: term } },
        { name: { contains: term } },
        { tramite_code: { contains: term } },
        { resolution_number: { contains: term } },
      ],
    };

    if (isRestrictedRole(role)) {
      where.process_status = {
        in: [...restrictStatusList(undefined)] as ProcessStatus[],
      };
    }

    const rows = await this.prisma.agreements.findMany({
      where,
      select: {
        id: true,
        title: true,
        name: true,
        tramite_code: true,
        resolution_number: true,
        process_status: true,
        institutions: { select: { name: true } },
      },
      take: 8,
      orderBy: { id: 'desc' },
    });

    return serializeBigInt(rows);
  }

  // ─── Semáforo de convenios (vigencia) ──────────────────────────────────────

  async getExpirationTracking(role?: string) {
    // Directorio completo: todos los convenios firmados/suscritos (misma
    // población base que los reportes), ordenados del más reciente al antiguo
    // por fecha de registro. El semáforo (temporal_status) se deriva en vivo
    // de la fecha de fin para que aquí y en reportes coincidan.
    const baseStatuses = CONVENTION_STATUSES;
    const restricted = isRestrictedRole(role);
    const statuses = restricted
      ? restrictStatusList({ in: baseStatuses })
      : baseStatuses;

    const agreements = await this.prisma.agreements.findMany({
      where: {
        process_status: {
          in: statuses as ProcessStatus[],
        },
      },
      include: {
        institutions: { select: { name: true } },
        agreement_types: { select: { name: true } },
        responsables: true,
      },
      orderBy: [{ registered_at: 'desc' }, { id: 'desc' }],
    });

    const rows = agreements.map((a) => {
      const temporal = deriveTemporalStatus(a.end_date);
      const row = {
        id: Number(a.id),
        tramite_code: a.tramite_code,
        title: a.title,
        name: a.name,
        resolution_number: a.resolution_number,
        validity_status: a.validity_status,
        process_status: a.process_status,
        start_date: a.start_date,
        end_date: a.end_date,
        institution_name: a.institutions?.name ?? null,
        agreement_type_name: a.agreement_types?.name ?? null,
        temporal_status: temporal.temporal_status,
        days_remaining: temporal.days_remaining,
        responsables: a.responsables,
      };

      // B6-9 · Confinamiento de campos: el rol restringido (`viewer`) ve el
      // semáforo (estado/vigencia) pero no los datos internos de gestión —los
      // responsables con sus datos de contacto—. Se omiten en el origen para
      // no depender de que el cliente decida no mostrarlos.
      if (restricted) {
        return { ...row, responsables: undefined };
      }
      return row;
    });

    return serializeBigInt(rows);
  }
}
