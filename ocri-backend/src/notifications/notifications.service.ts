import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  CONVENTION_STATUSES,
  EXPIRATION_WARNING_DAYS,
  ProcessStatus,
  serializeBigInt,
  toUtcDateOnly,
  utcToday,
} from '../common/process.constants';
import { isRestrictedRole, restrictStatusList } from '../common/visibility';

export type NotificationType = 'expiring' | 'expired' | 'pending_area';

export interface NotificationItem {
  id: string;
  type: NotificationType;
  agreement_id: number;
  title: string;
  expediente: string;
  message: string;
  fecha: string | null;
  dias_restantes?: number | null;
}

const MAX_ITEMS = 25;
const MAX_EXPIRED_TAKE = 500;
const MAX_EXPIRING_TAKE = 500;
const MAX_OPINIONS_TAKE = 100;

@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService) {}

  private startOfToday(): Date {
    return utcToday();
  }

  private daysFromToday(date: Date): number {
    const now = this.startOfToday();
    const d = toUtcDateOnly(date);
    return Math.round((d.getTime() - now.getTime()) / 86400000);
  }

  private expedienteOf(a: {
    id: bigint;
    tramite_code: string | null;
    resolution_number?: string | null;
  }): string {
    return a.tramite_code || a.resolution_number || `Propuesta #${a.id}`;
  }

  /**
   * Devuelve las notificaciones pendientes (no reconocidas) para un usuario.
   * Las notificaciones son derivadas (no persistidas); los avisos que el
   * usuario ya marcó como leídos se guardan en `notification_acknowledgements`
   * y se excluyen tanto del listado como de la cuenta `total`.
   */
  async findAll(userId?: number, role?: string) {
    // Confinamiento de lectura por rol (Fase 5 · H5.2): el `viewer` no debe
    // recibir avisos derivados de convenios en etapas internas.
    const restricted = isRestrictedRole(role);
    const acknowledged = await this.loadAcknowledgedKeys(userId);

    // Pedimos solo los vencidos necesarios para llenar los 25 ítems visibles
    // incluso descontando claves ya leídas; si hay más vencidos en BD, el total
    // exacto se obtiene con un `count()` liviano sin transferir filas extra.
    let expiredAckCount = 0;
    for (const key of acknowledged) {
      if (key.startsWith('expired-')) expiredAckCount++;
    }
    const expiredTake = Math.min(MAX_EXPIRED_TAKE, MAX_ITEMS + expiredAckCount);

    // Cargas en paralelo: notificaciones derivadas acotadas con LIMIT.
    const [expiring, expired, withOpinions] = await Promise.all([
      this.queryExpiring(restricted, MAX_EXPIRING_TAKE),
      this.queryExpired(restricted, expiredTake),
      this.queryWithOpinions(restricted, MAX_OPINIONS_TAKE),
    ]);

    const now = this.startOfToday();
    const items: NotificationItem[] = [];
    let ackedExpiredInWindow = 0;

    for (const a of expired) {
      const endIso = a.end_date
        ? a.end_date.toISOString().slice(0, 10)
        : 'none';
      const key = `expired-${a.id}-${endIso}`;
      if (acknowledged.has(key)) {
        ackedExpiredInWindow++;
        continue;
      }
      items.push({
        id: key,
        type: 'expired',
        agreement_id: Number(a.id),
        title: a.title,
        expediente: this.expedienteOf(a),
        message: 'Convenio vencido',
        fecha: a.end_date ? a.end_date.toISOString().slice(0, 10) : null,
      });
    }

    for (const a of expiring) {
      const endIso = a.end_date
        ? a.end_date.toISOString().slice(0, 10)
        : 'none';
      const key = `expiring-${a.id}-${endIso}`;
      if (acknowledged.has(key)) continue;
      const days = a.end_date ? this.daysFromToday(a.end_date) : null;
      items.push({
        id: key,
        type: 'expiring',
        agreement_id: Number(a.id),
        title: a.title,
        expediente: this.expedienteOf(a),
        message:
          days === null
            ? 'Próximo a vencer'
            : `Próximo a vencer en ${days} día(s)`,
        fecha: a.end_date ? a.end_date.toISOString().slice(0, 10) : null,
        dias_restantes: days,
      });
    }

    const isPendingOpinion = (r: {
      status: string;
      response_date?: Date | null;
    }) =>
      r.status !== 'CANCELADA' &&
      !(r.status === 'VALIDADA' && r.response_date != null);

    for (const a of withOpinions) {
      const requests = a.opinion_requests ?? [];

      const vencidas = requests.filter(
        (r) => isPendingOpinion(r) && r.due_at && new Date(r.due_at) < now,
      );
      const pendientes = requests.filter((r) => isPendingOpinion(r));

      if (pendientes.length === 0) continue;

      const key = `pending_area-${a.id}-${vencidas.length > 0 ? 'overdue' : 'pending'}`;
      if (acknowledged.has(key)) continue;

      if (vencidas.length > 0) {
        const names = vencidas
          .map((r) => r.dependencias?.name ?? 'Dependencia')
          .join(', ');
        items.push({
          id: key,
          type: 'pending_area',
          agreement_id: Number(a.id),
          title: a.title,
          expediente: this.expedienteOf(a),
          message: `${vencidas.length} opinión(es) con plazo vencido: ${names}`,
          fecha: null,
        });
      } else {
        const names = pendientes
          .map((r) => r.dependencias?.name ?? 'Dependencia')
          .join(', ');
        items.push({
          id: key,
          type: 'pending_area',
          agreement_id: Number(a.id),
          title: a.title,
          expediente: this.expedienteOf(a),
          message: `${pendientes.length} opinión(es) pendiente(s): ${names}`,
          fecha: null,
        });
      }
    }

    const rank: Record<NotificationType, number> = {
      expired: 0,
      expiring: 1,
      pending_area: 2,
    };

    items.sort((a, b) => {
      const byRank = rank[a.type] - rank[b.type];
      if (byRank !== 0) return byRank;
      if (a.type === 'expiring') {
        return (a.dias_restantes ?? 999) - (b.dias_restantes ?? 999);
      }
      if (a.type === 'expired') {
        // Fecha descendente: el vencido más reciente primero.
        return (b.fecha ?? '').localeCompare(a.fecha ?? '');
      }
      return (a.title ?? '').localeCompare(b.title ?? '');
    });

    let extraExpiredCount = 0;
    if (expired.length === expiredTake) {
      const totalExpiredInDb = await this.countExpired(restricted);
      const ackedBeyondWindow = Math.max(
        0,
        expiredAckCount - ackedExpiredInWindow,
      );
      extraExpiredCount = Math.max(
        0,
        totalExpiredInDb - expired.length - ackedBeyondWindow,
      );
    }

    return serializeBigInt({
      total: items.length + extraExpiredCount,
      items: items.slice(0, MAX_ITEMS),
    });
  }

  /**
   * Marca TODAS las notificaciones derivadas actuales como leídas para el
   * usuario (independientemente del tope de ítems visibles en el dropdown).
   * Devuelve la cantidad que sigue pendiente (nuevas que surjan tras la marca).
   */
  async readAll(userId: number, role?: string): Promise<{ pending: number }> {
    if (!userId) {
      throw new BadRequestException('Usuario autenticado requerido.');
    }

    const keys = await this.collectAllKeys(role);
    if (keys.length === 0) {
      return { pending: 0 };
    }

    await this.persistAcknowledgedKeys(userId, keys);

    return { pending: 0 };
  }

  /**
   * Restablece el estado de "leído" de todas las notificaciones del usuario:
   * borra sus acknowledgments para que vuelvan a aparecer como pendientes.
   * Devuelve la cantidad total de notificaciones que vuelve a estar pendiente.
   */
  async resetRead(userId: number, role?: string): Promise<{ pending: number }> {
    if (!userId) {
      throw new BadRequestException('Usuario autenticado requerido.');
    }

    await this.prisma.notification_acknowledgements.deleteMany({
      where: { user_id: BigInt(userId) },
    });

    const { total } = await this.findAll(userId, role);
    return { pending: total };
  }

  /**
   * Marca un conjunto de notificaciones como leídas para el usuario.
   * Ignora las claves ya reconocidas y las que no existan en la BD.
   * Devuelve la cantidad de notificaciones que siguen pendientes.
   */
  async acknowledge(
    userId: number,
    keys: string[],
    role?: string,
  ): Promise<{ pending: number }> {
    if (!userId) {
      throw new BadRequestException('Usuario autenticado requerido.');
    }
    if (!Array.isArray(keys) || keys.length === 0) {
      throw new BadRequestException('No hay notificaciones para marcar.');
    }

    const normalized = [...new Set(keys)]
      .map((k) => k.trim())
      .filter((k) => k && k.length <= 120);

    if (normalized.length === 0) {
      throw new BadRequestException('No hay notificaciones para marcar.');
    }

    await this.persistAcknowledgedKeys(userId, normalized);

    const [allKeys, acknowledged] = await Promise.all([
      this.collectAllKeys(role),
      this.loadAcknowledgedKeys(userId),
    ]);
    const pending = allKeys.filter((k) => !acknowledged.has(k)).length;
    return { pending };
  }

  /**
   * Inserta como leídas las claves del usuario que aún no lo están.
   * `skipDuplicates` hace la operación idempotente: antes se hacía un
   * findMany + createMany en dos pasos, y dos acks simultáneos con la misma
   * clave reventaban el @unique([user_id, key]) en un P2002 (500).
   */
  private async persistAcknowledgedKeys(
    userId: number,
    keys: string[],
  ): Promise<void> {
    if (keys.length === 0) return;

    await this.prisma.notification_acknowledgements.createMany({
      data: keys.map((key) => ({
        user_id: BigInt(userId),
        key,
        read_at: new Date(),
      })),
      skipDuplicates: true,
    });
  }

  /**
   * Reúne todas las claves de notificaciones derivadas actualmente (sin tope).
   */
  private async collectAllKeys(role?: string): Promise<string[]> {
    const restricted = isRestrictedRole(role);
    const [expiring, expired, withOpinions] = await Promise.all([
      this.queryExpiring(restricted),
      this.queryExpired(restricted),
      this.queryWithOpinions(restricted),
    ]);

    const now = this.startOfToday();
    const keys: string[] = [];
    for (const a of expired) {
      const endIso = a.end_date
        ? a.end_date.toISOString().slice(0, 10)
        : 'none';
      keys.push(`expired-${a.id}-${endIso}`);
    }
    for (const a of expiring) {
      const endIso = a.end_date
        ? a.end_date.toISOString().slice(0, 10)
        : 'none';
      keys.push(`expiring-${a.id}-${endIso}`);
    }
    for (const a of withOpinions) {
      const requests = a.opinion_requests ?? [];
      const pendientes = requests.filter(
        (r) =>
          r.status !== 'CANCELADA' &&
          !(r.status === 'VALIDADA' && r.response_date != null),
      );
      if (pendientes.length > 0) {
        const hasOverdue = pendientes.some(
          (r) => r.due_at && new Date(r.due_at) < now,
        );
        keys.push(`pending_area-${a.id}-${hasOverdue ? 'overdue' : 'pending'}`);
      }
    }
    return keys;
  }

  /** Claves ya reconocidas por el usuario (incluye caso "sin usuario"). */
  private async loadAcknowledgedKeys(userId?: number): Promise<Set<string>> {
    if (!userId) return new Set<string>();
    const rows = await this.prisma.notification_acknowledgements.findMany({
      where: { user_id: BigInt(userId) },
      select: { key: true },
    });
    return new Set(rows.map((r) => r.key));
  }

  /**
   * Filtro de estado para alertas de vigencia (vencidos / por vencer): siempre
   * restringido a convenios formalizados (nunca propuestas) y confinado aún más
   * si el rol es restringido (`viewer`).
   */
  private conventionStatusWhere(
    restricted: boolean,
  ): Prisma.agreementsWhereInput {
    const statuses = restricted
      ? (restrictStatusList({ in: CONVENTION_STATUSES }) as ProcessStatus[])
      : CONVENTION_STATUSES;
    return {
      process_status: {
        in: statuses,
      },
    };
  }

  private queryExpiring(restricted = false, take = MAX_EXPIRING_TAKE) {
    const now = this.startOfToday();
    const warningDate = new Date(now);
    warningDate.setUTCDate(warningDate.getUTCDate() + EXPIRATION_WARNING_DAYS);
    return this.prisma.agreements.findMany({
      where: {
        ...this.conventionStatusWhere(restricted),
        validity_status: 'VIGENTE',
        end_date: { gte: now, lte: warningDate },
      },
      select: {
        id: true,
        tramite_code: true,
        title: true,
        resolution_number: true,
        end_date: true,
      },
      orderBy: [{ end_date: 'asc' }, { id: 'asc' }],
      take,
    });
  }

  private expiredWhere(restricted: boolean): Prisma.agreementsWhereInput {
    const now = this.startOfToday();
    return {
      ...this.conventionStatusWhere(restricted),
      OR: [
        { validity_status: 'VENCIDO' },
        {
          validity_status: 'VIGENTE',
          end_date: { lt: now },
        },
      ],
    };
  }

  private queryExpired(restricted = false, take = MAX_EXPIRED_TAKE) {
    return this.prisma.agreements.findMany({
      where: this.expiredWhere(restricted),
      select: {
        id: true,
        tramite_code: true,
        title: true,
        resolution_number: true,
        end_date: true,
      },
      orderBy: [{ end_date: 'desc' }, { id: 'asc' }],
      take,
    });
  }

  private async countExpired(restricted = false): Promise<number> {
    return this.prisma.agreements.count({
      where: this.expiredWhere(restricted),
    });
  }

  private queryWithOpinions(restricted = false, take = MAX_OPINIONS_TAKE) {
    const inFlight: ProcessStatus[] = [
      'RECEPCIONADA',
      'OPINIONES_EN_CURSO',
      'OPINIONES_COMPLETAS',
    ];
    // El spread no sirve aquí: `process_status` quedaría sobrescrito. Se
    // intersecta el conjunto en trámite con lo visible (vacío para viewer).
    const statuses = restricted
      ? (restrictStatusList({ in: inFlight }) as ProcessStatus[])
      : inFlight;
    if (statuses.length === 0) return [];
    const pendingStage1OpinionWhere: Prisma.opinion_requestsWhereInput = {
      stage: 'ETAPA_1_PROPUESTA',
      adenda_id: null,
      OR: [
        { status: { notIn: ['VALIDADA', 'CANCELADA'] } },
        { status: 'VALIDADA', response_date: null },
      ],
    };
    return this.prisma.agreements.findMany({
      where: {
        process_status: { in: statuses },
        opinion_requests: {
          some: pendingStage1OpinionWhere,
        },
      },
      select: {
        id: true,
        tramite_code: true,
        title: true,
        resolution_number: true,
        opinion_requests: {
          where: pendingStage1OpinionWhere,
          select: {
            status: true,
            response_date: true,
            due_at: true,
            dependencias: { select: { name: true } },
          },
        },
      },
      orderBy: { id: 'desc' },
      take,
    });
  }
}
