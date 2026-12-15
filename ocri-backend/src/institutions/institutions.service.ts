import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  CONVENTION_STATUSES,
  ProcessStatus,
  serializeBigInt,
} from '../common/process.constants';
import {
  isRestrictedRole,
  redactAgreementForViewer,
  restrictStatusList,
} from '../common/visibility';
import { AuditActor, AuditService } from '../audit/audit.service';
import { CreateInstitutionDto } from './dto/create-institution.dto';
import { FilterInstitutionsDto } from './dto/filter-institutions.dto';
import { UpdateInstitutionDto } from './dto/update-institution.dto';

@Injectable()
export class InstitutionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Forzado de categorización alineado a las opciones canónicas del sistema.
   * Si el usuario selecciona explícitamente un tipo válido, se respeta.
   */
  private categorizeType(name: string, inputType: string): string {
    const cleanName = name.trim().toUpperCase();
    const cleanType = inputType.trim().toUpperCase();

    const OFFICIAL_TYPES = [
      'Universidad Nacional',
      'Universidad Privada',
      'Universidad Internacional',
      'Sector Público',
      'Entidad Gubernamental',
      'Educación',
      'Salud',
      'Comunidades',
      'Empresa Nacional',
      'Empresa Internacional',
      'Empresa Privada',
      'Organización Internacional',
      'Otros',
    ];

    // Si coincide exactamente con alguna categoría válida enviada en inputType, se respeta
    const matched = OFFICIAL_TYPES.find((t) => t.toUpperCase() === cleanType);
    if (matched) return matched;

    // 1. Universidades
    if (cleanName.includes('UNIVERSIDAD')) {
      if (cleanName.includes('NACIONAL')) return 'Universidad Nacional';
      return 'Universidad Privada';
    }

    // 2. Entidad Gubernamental / Sector Público / Salud / Educación
    if (
      cleanType.includes('GUBERNAMENTAL') ||
      cleanType.includes('SECTOR PÚBLICO') ||
      cleanType.includes('SECTOR PUBLICO') ||
      cleanType.includes('SALUD') ||
      cleanType.includes('EDUCACIÓN') ||
      cleanType.includes('EDUCACION') ||
      cleanName.includes('MUNICIPALIDAD') ||
      cleanName.includes('MINISTERIO') ||
      cleanName.includes('GOBIERNO REGIONAL') ||
      cleanName.includes('HOSPITAL') ||
      cleanName.includes('ESSALUD') ||
      cleanName.includes('CLINICA') ||
      cleanName.includes('CLÍNICA') ||
      cleanName.includes('INDECOPI') ||
      cleanName.includes('INEI') ||
      cleanName.includes('SERFOR') ||
      cleanName.includes('SUNAFIL') ||
      cleanName.includes('INPE') ||
      cleanName.includes('PROVIAS') ||
      cleanName.includes('I.E.') ||
      cleanName.includes('COLEGIO') ||
      cleanName.includes('INSTITUTO')
    ) {
      return 'Sector Público';
    }

    // 3. Comunidades
    if (cleanType.includes('COMUNIDAD') || cleanName.includes('COMUNIDAD')) {
      return 'Comunidades';
    }

    // 4. Empresa Privada / Nacional
    if (
      cleanType.includes('EMPRESA PRIVADA') ||
      cleanType.includes('EMPRESA') ||
      cleanName.includes('SAC') ||
      cleanName.includes('EIRL') ||
      cleanName.includes('S.R.L.') ||
      cleanName.includes('S.A.') ||
      cleanName.includes('SCRL')
    ) {
      return 'Empresa Privada';
    }

    // 5. Organización Internacional
    if (
      cleanType.includes('INTERNACIONAL') ||
      cleanName.includes('ORGANIZACION') ||
      cleanName.includes('ORGANIZACIÓN') ||
      cleanName.includes('EMBAJADA') ||
      cleanName.includes('OEA') ||
      cleanName.includes('ONU')
    ) {
      return 'Organización Internacional';
    }

    return 'Otros';
  }

  async create(dto: CreateInstitutionDto, actor?: AuditActor) {
    const nameUpper = dto.name.trim().toUpperCase();

    // Verificación para evitar duplicados en BD
    const existingInstitution = await this.prisma.institutions.findFirst({
      where: { name: nameUpper },
    });

    if (existingInstitution) {
      return serializeBigInt(existingInstitution);
    }

    const finalType = this.categorizeType(nameUpper, dto.type);

    let created: Awaited<ReturnType<typeof this.prisma.institutions.create>>;
    try {
      created = await this.prisma.institutions.create({
        data: {
          name: nameUpper,
          country: dto.country.trim().toUpperCase(),
          type: finalType,
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          `Ya existe una institución registrada con el nombre "${nameUpper}".`,
        );
      }
      throw error;
    }

    await this.audit.record({
      entity: 'institutions',
      entityId: created.id,
      action: 'CREATE',
      actor,
      description: `${created.name} — ${created.country}`,
      changes: {
        name: { before: null, after: created.name },
        country: { before: null, after: created.country },
        type: { before: null, after: created.type },
      },
    });

    return serializeBigInt(created);
  }

  async findAll(filter: FilterInstitutionsDto, role?: string) {
    const { search, limit = 12, per_page } = filter;
    const page = Math.min(
      500,
      Math.max(1, Math.trunc(Number(filter.page)) || 1),
    );
    const take = Math.min(
      100,
      Math.max(1, Math.trunc(Number(per_page || limit)) || 12),
    );
    const skip = (page - 1) * take;

    const where: Prisma.institutionsWhereInput = {};

    if (search) {
      const term = search.trim();
      where.OR = [
        { name: { contains: term } },
        { country: { contains: term } },
        { type: { contains: term } },
      ];
    }

    const restricted = isRestrictedRole(role);
    const countedStatuses = restricted
      ? (restrictStatusList({ in: CONVENTION_STATUSES }) as ProcessStatus[])
      : CONVENTION_STATUSES;

    const [data, total] = await Promise.all([
      this.prisma.institutions.findMany({
        where,
        skip,
        take,
        orderBy: { id: 'desc' },
        include: {
          _count: {
            select: {
              agreements: {
                where: {
                  process_status: {
                    in: countedStatuses,
                  },
                },
              },
            },
          },
        },
      }),
      this.prisma.institutions.count({ where }),
    ]);

    return serializeBigInt({
      data,
      meta: {
        total,
        page: Number(page),
        last_page: Math.max(1, Math.ceil(total / take)),
      },
    });
  }

  /** Búsqueda liviana para el buscador del header (name, country) */
  async search(q?: string) {
    const term = (q ?? '').trim();
    if (!term) {
      return [];
    }

    const rows = await this.prisma.institutions.findMany({
      where: {
        OR: [{ name: { contains: term } }, { country: { contains: term } }],
      },
      select: { id: true, name: true, country: true, type: true },
      take: 8,
      orderBy: { id: 'desc' },
    });

    return serializeBigInt(rows);
  }

  /** Autocompletado por nombre: exacto primero, luego prefijo y luego resto. */
  async autocomplete(q?: string) {
    const term = (q ?? '').trim();
    if (term.length < 2) {
      return [];
    }
    const upper = term.toUpperCase();

    const records = await this.prisma.institutions.findMany({
      where: { name: { contains: term } },
      select: { id: true, name: true, country: true, type: true },
      take: 20,
      orderBy: { name: 'asc' },
    });

    // El score se envuelve en `record` en lugar de añadirse con spread para
    // poder ordenarlo y luego devolver solo los datos: omitirlo con
    // desestructuración de resto (`({ score, ...rest }) => rest`) dispara
    // no-unused-vars.
    const scored = records.map((r) => {
      const name = r.name.toUpperCase();
      return {
        record: r,
        score: name === upper ? 0 : name.startsWith(upper) ? 1 : 2,
      };
    });

    scored.sort(
      (a, b) => a.score - b.score || a.record.name.localeCompare(b.record.name),
    );

    return serializeBigInt(scored.slice(0, 8).map((s) => s.record));
  }

  async getCountries(): Promise<string[]> {
    const records = await this.prisma.institutions.findMany({
      select: { country: true },
      distinct: ['country'],
      where: {
        country: {
          not: '',
        },
      },
      orderBy: { country: 'asc' },
    });

    return records
      .map((r: { country: string | null }) => r.country)
      .filter((c: string | null): c is string => Boolean(c));
  }

  async getTypes(): Promise<string[]> {
    const records = await this.prisma.institutions.findMany({
      select: { type: true },
      distinct: ['type'],
      where: {
        type: {
          not: '',
        },
      },
      orderBy: { type: 'asc' },
    });

    return records
      .map((r: { type: string | null }) => r.type)
      .filter((t: string | null): t is string => Boolean(t && t.trim() !== ''));
  }

  async findOne(id: number, role?: string) {
    // El detalle incluye los convenios de la institución. Para un rol
    // restringido (viewer) solo se anidan los estados formalizados; de lo
    // contrario este endpoint sería un atajo para leer convenios en etapas
    // internas y evadir el confinamiento de la Fase 2 (H2.1).
    const restricted = isRestrictedRole(role);

    const institution = await this.prisma.institutions.findUnique({
      where: { id },
      include: {
        agreements: {
          where: restricted
            ? {
                process_status: {
                  in: restrictStatusList(undefined) as ProcessStatus[],
                },
              }
            : undefined,
          orderBy: { id: 'desc' },
          take: 200,
          include: {
            agreement_types: true,
          },
        },
      },
    });

    if (!institution) {
      throw new NotFoundException(`Institución con ID ${id} no encontrada.`);
    }

    if (restricted) {
      return serializeBigInt({
        ...institution,
        agreements: institution.agreements.map((a) =>
          redactAgreementForViewer(a),
        ),
      });
    }

    return serializeBigInt(institution);
  }

  async update(id: number, dto: UpdateInstitutionDto, actor?: AuditActor) {
    const institution = await this.prisma.institutions.findUnique({
      where: { id },
    });

    if (!institution) {
      throw new NotFoundException(`Institución con ID ${id} no encontrada.`);
    }

    const name = dto.name ? dto.name.trim().toUpperCase() : institution.name;
    const country = dto.country
      ? dto.country.trim().toUpperCase()
      : institution.country;
    const inputType = dto.type ?? institution.type;

    // Evita duplicados si el nombre cambió a uno ya existente
    if (dto.name) {
      const existingInstitution = await this.prisma.institutions.findFirst({
        where: { name, NOT: { id } },
      });

      if (existingInstitution) {
        throw new BadRequestException(
          `Ya existe una institución registrada con el nombre "${name}".`,
        );
      }
    }

    const finalType = this.categorizeType(name, inputType);

    let updated: Awaited<ReturnType<typeof this.prisma.institutions.update>>;
    try {
      updated = await this.prisma.institutions.update({
        where: { id },
        data: {
          name,
          country,
          type: finalType,
          updated_at: new Date(),
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          `Ya existe una institución registrada con el nombre "${name}".`,
        );
      }
      throw error;
    }

    // Traza campo a campo: el `type` se normaliza en silencio (categorizeType),
    // así que la auditoría deja constancia del valor real guardado.
    const changes: Record<string, { before: unknown; after: unknown }> = {};
    if (name !== institution.name) {
      changes.name = { before: institution.name, after: name };
    }
    if (country !== institution.country) {
      changes.country = { before: institution.country, after: country };
    }
    if (finalType !== institution.type) {
      changes.type = { before: institution.type, after: finalType };
    }

    if (Object.keys(changes).length > 0) {
      await this.audit.record({
        entity: 'institutions',
        entityId: updated.id,
        action: 'UPDATE',
        actor,
        description: `${updated.name} — ${updated.country}`,
        changes,
      });
    }

    return serializeBigInt(updated);
  }

  async remove(id: number, actor?: AuditActor) {
    const institution = await this.prisma.institutions.findUnique({
      where: { id },
      include: {
        _count: {
          select: { agreements: true },
        },
      },
    });

    if (!institution) {
      throw new NotFoundException(`Institución con ID ${id} no encontrada.`);
    }

    if (institution._count.agreements > 0) {
      throw new BadRequestException(
        'Restricción de integridad: No se puede eliminar una institución vinculada a convenios vigentes.',
      );
    }

    const deleted = await this.prisma.institutions.delete({
      where: { id },
    });

    await this.audit.record({
      entity: 'institutions',
      entityId: deleted.id,
      action: 'DELETE',
      actor,
      description: `${deleted.name} — ${deleted.country}`,
      changes: {
        name: { before: deleted.name, after: null },
        country: { before: deleted.country, after: null },
        type: { before: deleted.type, after: null },
      },
    });

    return serializeBigInt(deleted);
  }
}
