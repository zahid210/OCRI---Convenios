import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { FilterSeguimientoDto } from './dto/filter-seguimiento.dto';
import { serializeBigInt, ProcessStatus } from '../common/process.constants';
import { isRestrictedRole, restrictStatusList } from '../common/visibility';

interface EntregableRow {
  id: number;
  type: string;
  status: string;
  title: string;
  period: string | null;
  version: number;
  submitted_at: string | null;
  registered_at: string | null;
  /**
   * Indica si ya se generó el oficio de solicitud. El estado en base pasa a
   * `SOLICITADO` al crear el entregable ("Iniciar Seguimiento" / "Solicitar
   * Informe"), pero el pedido al responsable no existe hasta que ese oficio se
   * genera y envía. La bandeja lo expone para que la interfaz pueda distinguir
   * "todavía no se le pidió" de "ya se le pidió".
   */
  tiene_solicitud: boolean;
}

export interface TrackingRow {
  id: number;
  expediente: string;
  titulo: string;
  tramite_code: string | null;
  resolution_number: string | null;
  institucion: string;
  pais: string;
  process_status: string;
  total_entregables: number;
  entregables_registrados: number;
  plan_trabajo: EntregableRow | null;
  planes_trabajo: EntregableRow[];
  informes: EntregableRow[];
  adendas?: Array<{
    id: number;
    correlative: number;
    type: string;
    status: string;
  }>;
  sin_entregables: boolean;
  pendiente_completar: boolean;
  progreso: number;
}

/**
 * Etapa 3 · Seguimiento: solo convenios cuyo seguimiento está en gestión
 * (EN_SEGUIMIENTO) o ya concluido. PUBLICADO es el cierre de la Etapa 2
 * (Registro) y NO pertenece a esta bandeja.
 */
const TRACKED_STATUSES = ['EN_SEGUIMIENTO', 'SEGUIMIENTO_CONCLUIDO'] as const;

@Injectable()
export class SeguimientoService {
  constructor(private readonly prisma: PrismaService) {}

  private buildWhere(
    filter: FilterSeguimientoDto,
    role?: string,
  ): Prisma.agreementsWhereInput {
    const where: Prisma.agreementsWhereInput = {
      process_status: { in: [...TRACKED_STATUSES] },
    };

    if (filter.search) {
      const term = filter.search.trim();
      where.OR = [
        { title: { contains: term } },
        { resolution_number: { contains: term } },
        { tramite_code: { contains: term } },
        { institutions: { name: { contains: term } } },
      ];
    }

    if (filter.process_status) {
      const requested = filter.process_status;
      if (
        TRACKED_STATUSES.includes(
          requested as (typeof TRACKED_STATUSES)[number],
        )
      ) {
        where.process_status =
          requested as Prisma.agreementsWhereInput['process_status'];
      }
    }

    // Confinamiento de lectura (B6-1): el rol restringido (`viewer`) nunca ve
    // estados no formalizados. Se intersecta como último paso para no ampliar
    // jamás su alcance, sin importar qué filtros haya aplicado antes. Hoy el
    // universo ya coincide con lo visible, pero así la regla no depende de que
    // `TRACKED_STATUSES` siga siendo un subconjunto de VIEWER_VISIBLE_STATUSES.
    if (isRestrictedRole(role)) {
      where.process_status = {
        in: restrictStatusList(where.process_status) as ProcessStatus[],
      };
    }

    return where;
  }

  private buildEntregable(d: {
    id: bigint;
    type: string;
    status: string;
    title: string;
    period: string | null;
    version: number;
    submitted_at: Date | null;
    registered_at: Date | null;
    documents?: { id: bigint }[];
  }): EntregableRow {
    return {
      id: Number(d.id),
      type: d.type,
      status: d.status,
      title: d.title,
      period: d.period,
      version: d.version,
      submitted_at: d.submitted_at
        ? new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Lima',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(d.submitted_at)
        : null,
      registered_at: d.registered_at
        ? new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Lima',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(d.registered_at)
        : null,
      tiene_solicitud: (d.documents?.length ?? 0) > 0,
    };
  }

  private buildRow(a: {
    id: bigint;
    tramite_code: string | null;
    resolution_number: string | null;
    title: string;
    process_status: string;
    institutions?: { name: string; country: string } | null;
    deliverables?: Array<{
      id: bigint;
      type: string;
      status: string;
      title: string;
      period: string | null;
      version: number;
      submitted_at: Date | null;
      registered_at: Date | null;
      documents?: Array<{ id: bigint }>;
    }>;
    adendas?: Array<{
      id: bigint;
      correlative: number;
      type: string;
      status: string;
    }>;
  }): TrackingRow {
    const deliverables = a.deliverables ?? [];
    const workPlans = deliverables.filter((d) => d.type === 'PLAN_DE_TRABAJO');
    const planTrabajo = workPlans[workPlans.length - 1] ?? null;
    const informes = deliverables.filter((d) => d.type !== 'PLAN_DE_TRABAJO');

    const registrados = deliverables.filter(
      (d) => d.status === 'REGISTRADO',
    ).length;
    const total = deliverables.length;

    return {
      id: Number(a.id),
      expediente: a.tramite_code || a.resolution_number || `Trámite #${a.id}`,
      titulo: a.title,
      tramite_code: a.tramite_code,
      resolution_number: a.resolution_number,
      institucion: a.institutions?.name || 'No especificada',
      pais: a.institutions?.country || 'PERÚ',
      process_status: a.process_status,
      total_entregables: total,
      entregables_registrados: registrados,
      plan_trabajo: planTrabajo ? this.buildEntregable(planTrabajo) : null,
      planes_trabajo: workPlans.map((wp) => this.buildEntregable(wp)),
      informes: informes.map((d) => this.buildEntregable(d)),
      adendas: (a.adendas ?? []).map((ad) => ({
        id: Number(ad.id),
        correlative: ad.correlative,
        type: ad.type,
        status: ad.status,
      })),
      sin_entregables: total === 0,
      pendiente_completar: total > 0 && registrados < total,
      progreso: total
        ? Math.round((registrados / total) * 100)
        : a.process_status === 'SEGUIMIENTO_CONCLUIDO'
          ? 100
          : 0,
    };
  }

  async findAll(filter: FilterSeguimientoDto, role?: string) {
    const page = Math.min(
      500,
      Math.max(1, Math.trunc(Number(filter.page)) || 1),
    );
    const perPage = Math.min(
      100,
      Math.max(1, Math.trunc(Number(filter.per_page)) || 10),
    );

    const where = this.buildWhere(filter, role);

    if (filter.pendientes === 'true') {
      // Equivalente al filtro en memoria (pendiente_completar || sin_entregables):
      // sin_entregables → sin deliverables; pendiente_completar → algún
      // entregable aún sin REGISTRAR (lo que implica al menos un deliverable).
      const existingAnd = where.AND
        ? Array.isArray(where.AND)
          ? where.AND
          : [where.AND]
        : [];
      where.AND = [
        ...existingAnd,
        {
          OR: [
            { deliverables: { none: {} } },
            { deliverables: { some: { status: { not: 'REGISTRADO' } } } },
          ],
        },
      ];
    }

    const restricted = isRestrictedRole(role);
    const [agreements, total] = await Promise.all([
      this.prisma.agreements.findMany({
        where,
        select: {
          id: true,
          tramite_code: true,
          resolution_number: true,
          title: true,
          process_status: true,
          institutions: { select: { name: true, country: true } },
          deliverables: {
            orderBy: [{ type: 'asc' }, { created_at: 'asc' }],
            select: {
              id: true,
              type: true,
              status: true,
              title: true,
              period: true,
              version: true,
              submitted_at: true,
              registered_at: true,
              documents: {
                where: { direction: 'SALIDA' },
                select: { id: true },
              },
            },
          },
          adendas: {
            where: restricted ? { status: 'REGISTRADA' } : undefined,
            orderBy: { correlative: 'asc' },
            select: {
              id: true,
              correlative: true,
              type: true,
              status: true,
            },
          },
        },
        orderBy: { id: 'desc' },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      this.prisma.agreements.count({ where }),
    ]);

    const data = agreements.map((a) => this.buildRow(a));

    const lastPage = Math.max(1, Math.ceil(total / perPage));

    return serializeBigInt({
      data,
      meta: {
        total,
        page,
        per_page: perPage,
        last_page: lastPage,
      },
    });
  }

  async summary(filter: FilterSeguimientoDto, role?: string) {
    const where = this.buildWhere(filter, role);

    const agreements = await this.prisma.agreements.findMany({
      where,
      include: {
        deliverables: {
          select: {
            type: true,
            status: true,
          },
        },
      },
    });

    let totalEntregables = 0;
    let registrados = 0;
    let conPendientes = 0;
    let sinEntregables = 0;
    const porEstado: Record<string, number> = {};

    for (const a of agreements) {
      porEstado[a.process_status] = (porEstado[a.process_status] ?? 0) + 1;
      const delivs = a.deliverables ?? [];
      const regPorAgreement = delivs.filter(
        (d) => d.status === 'REGISTRADO',
      ).length;
      totalEntregables += delivs.length;
      registrados += regPorAgreement;
      if (delivs.length > 0 && regPorAgreement < delivs.length)
        conPendientes += 1;
      if (delivs.length === 0) sinEntregables += 1;
    }

    return serializeBigInt({
      total: agreements.length,
      por_estado: porEstado,
      con_pendientes: conPendientes,
      sin_entregables: sinEntregables,
      total_entregables: totalEntregables,
      entregables_registrados: registrados,
    });
  }
}
