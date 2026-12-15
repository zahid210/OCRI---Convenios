import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { Prisma, user_role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditActor, AuditService } from '../audit/audit.service';
import { BCRYPT_ROUNDS } from '../auth/auth.constants';
import {
  getAllowedEmailDomains,
  getAuthMode,
  isAllowedEmailDomain,
} from '../auth/auth-config';
import { serializeBigInt } from '../common/process.constants';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';

interface UserFilters {
  search?: string;
  page?: string | number;
  per_page?: string | number;
  role?: string;
}

const USER_PUBLIC_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
  is_active: true,
  microsoft_oid: true,
  last_login_at: true,
  created_at: true,
  updated_at: true,
} as const;

type PublicUserRow = {
  id: bigint;
  name: string;
  email: string;
  role: user_role;
  is_active?: boolean;
  microsoft_oid?: string | null;
  last_login_at?: Date | null;
  created_at: Date | null;
  updated_at: Date | null;
};

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  async findByEmail(email: string) {
    return this.prisma.users.findUnique({
      where: { email: UsersService.normalizeEmail(email) },
    });
  }

  async findById(id: number) {
    return this.prisma.users.findUnique({
      where: { id: BigInt(id) },
    });
  }

  async findByMicrosoftOid(oid: string) {
    return this.prisma.users.findUnique({
      where: { microsoft_oid: oid },
    });
  }

  /**
   * Registra un ingreso exitoso. En el primer ingreso con Microsoft vincula el
   * Object ID de Entra ID a la cuenta (solo si aún no tenía uno).
   */
  async recordLogin(id: number, microsoftOid?: string) {
    await this.prisma.users.update({
      where: { id: BigInt(id) },
      data: {
        last_login_at: new Date(),
        ...(microsoftOid ? { microsoft_oid: microsoftOid } : {}),
      },
    });
  }

  /** Normaliza correos (trim + minúsculas) de forma consistente en altas/cambios. */
  private static normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  private static toPublicUser(row: PublicUserRow) {
    const { microsoft_oid, ...rest } = row;
    return serializeBigInt({
      ...rest,
      is_active: row.is_active ?? true,
      microsoft_linked: Boolean(microsoft_oid),
    });
  }

  private static assertAllowedEmail(email: string): void {
    if (getAuthMode() === 'microsoft' && !isAllowedEmailDomain(email)) {
      const domains = getAllowedEmailDomains()
        .map((d) => `@${d}`)
        .join(', ');
      throw new BadRequestException(
        `Solo se permiten correos institucionales (${domains}).`,
      );
    }
  }

  /**
   * Revoca las sesiones activas de un usuario incrementando su `token_version`.
   * Lo usan el logout (POST /api/auth/logout) para invalidar el token actual.
   */
  async bumpTokenVersion(id: number) {
    await this.prisma.users.update({
      where: { id: BigInt(id) },
      data: { token_version: { increment: 1 } },
    });
  }

  async findAll(filters: UserFilters = {}) {
    // Defensa en profundidad (B8-5): el DTO ya acota page/per_page, pero el
    // servicio también se invoca con objetos crudos; se limita aquí para que un
    // per_page desmedido no materialice la tabla completa.
    const page = Math.min(
      500,
      Math.max(1, Math.trunc(Number(filters.page)) || 1),
    );
    const perPage = Math.min(
      100,
      Math.max(1, Math.trunc(Number(filters.per_page)) || 10),
    );
    const skip = (page - 1) * perPage;

    const where: Prisma.usersWhereInput = {};

    if (filters.search) {
      where.OR = [
        { name: { contains: filters.search.trim() } },
        { email: { contains: filters.search.trim() } },
      ];
    }

    if (filters.role) {
      where.role = filters.role as user_role;
    }

    const [total, data] = await Promise.all([
      this.prisma.users.count({ where }),
      this.prisma.users.findMany({
        where,
        select: USER_PUBLIC_SELECT,
        orderBy: { id: 'asc' },
        skip,
        take: perPage,
      }),
    ]);

    return {
      data: data.map((row) => UsersService.toPublicUser(row)),
      meta: {
        total,
        page,
        per_page: perPage,
        last_page: Math.max(1, Math.ceil(total / perPage)),
      },
    };
  }

  async create(dto: CreateUserDto, actor?: AuditActor) {
    const email = UsersService.normalizeEmail(dto.email);
    UsersService.assertAllowedEmail(email);

    if (!dto.password && getAuthMode() === 'local') {
      throw new BadRequestException(
        'La contraseña es requerida cuando el inicio de sesión es local.',
      );
    }

    const existing = await this.prisma.users.findUnique({
      where: { email },
    });

    if (existing) {
      throw new ConflictException('Ya existe un usuario con ese correo.');
    }

    const hashedPassword = dto.password
      ? await bcrypt.hash(dto.password, BCRYPT_ROUNDS)
      : null;

    try {
      const user = await this.prisma.users.create({
        data: {
          name: dto.name,
          email,
          password: hashedPassword,
          role: dto.role as user_role,
          is_active: true,
          password_changed_at: hashedPassword ? new Date() : null,
        },
        select: USER_PUBLIC_SELECT,
      });

      await this.audit?.record({
        entity: 'users',
        entityId: user.id,
        action: 'CREATE',
        actor,
        description: `${user.email} (${user.role})`,
        changes: {
          name: { before: null, after: user.name },
          email: { before: null, after: user.email },
          role: { before: null, after: user.role },
        },
      });

      return UsersService.toPublicUser(user);
    } catch (err) {
      // La comprobación previa no basta: dos altas simultáneas del mismo correo
      // pasan el findUnique y solo una gana en la BD. El P2002 se traduce a 409
      // en vez de aflorar como 500.
      if (UsersService.isUniqueViolation(err)) {
        throw new ConflictException('Ya existe un usuario con ese correo.');
      }
      throw err;
    }
  }

  async update(
    id: number,
    dto: UpdateUserDto,
    actor?: AuditActor,
    requestingUserId?: number,
  ) {
    if (
      requestingUserId &&
      id === requestingUserId &&
      dto.is_active === false
    ) {
      throw new BadRequestException('No puedes desactivar tu propia cuenta.');
    }

    const user = await this.prisma.users.findUnique({
      where: { id: BigInt(id) },
    });

    if (!user) {
      throw new NotFoundException(`Usuario con ID ${id} no encontrado.`);
    }

    if (dto.email) {
      const email = UsersService.normalizeEmail(dto.email);
      UsersService.assertAllowedEmail(email);
      if (email !== user.email) {
        const existing = await this.prisma.users.findUnique({
          where: { email },
        });
        if (existing) {
          throw new ConflictException('Ya existe un usuario con ese correo.');
        }
      }
    }

    const wasActive = user.is_active ?? true;
    const demotingAdmin =
      user.role === 'admin' && dto.role !== undefined && dto.role !== user.role;
    const deactivatingAdmin =
      user.role === 'admin' && wasActive && dto.is_active === false;
    const needsAdminLock = wasActive && (demotingAdmin || deactivatingAdmin);

    const data: {
      name?: string;
      email?: string;
      role?: user_role;
      password?: string;
      microsoft_oid?: null;
      is_active?: boolean;
      token_version?: { increment: number };
      password_changed_at?: Date;
      updated_at?: Date;
    } = { updated_at: new Date() };

    if (dto.name !== undefined) data.name = dto.name;
    if (dto.email !== undefined) {
      data.email = UsersService.normalizeEmail(dto.email);
      // Un cambio de correo exige nueva sesión y limpia el vínculo Microsoft
      // previo para que el nuevo correo vincule su propia identidad Entra ID.
      if (data.email !== user.email) {
        data.token_version = { increment: 1 };
        data.microsoft_oid = null;
      }
    }
    if (dto.role !== undefined) data.role = dto.role as user_role;
    if (dto.role !== undefined && dto.role !== user.role) {
      // Un cambio de rol debe reflejarse en las próximas peticiones: invalida
      // las sesiones actuales en lugar de esperar a que expiren (8h).
      data.token_version = { increment: 1 };
    }
    if (dto.is_active !== undefined && dto.is_active !== wasActive) {
      data.is_active = dto.is_active;
      if (!dto.is_active) {
        data.token_version = { increment: 1 };
      }
    }
    if (dto.password) {
      data.password = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);
      // Cambio de contraseña: revoca las sesiones vigentes y registra la fecha.
      data.token_version = { increment: 1 };
      data.password_changed_at = new Date();
    }

    try {
      const updated = needsAdminLock
        ? await this.prisma.$transaction(async (tx) => {
            // FOR UPDATE serializa a los que intentan quitar admins a la vez:
            // el segundo espera al primero y vuelve a contar con el estado ya
            // consolidado, en lugar de decidir sobre una foto obsoleta.
            const admins = await UsersService.countAdminsLocked(tx);
            if (admins <= 1) {
              throw new BadRequestException(
                deactivatingAdmin
                  ? 'No se puede desactivar al último administrador activo del sistema.'
                  : 'No se puede cambiar el rol del último administrador del sistema.',
              );
            }
            return tx.users.update({
              where: { id: BigInt(id) },
              data,
              select: USER_PUBLIC_SELECT,
            });
          })
        : await this.prisma.users.update({
            where: { id: BigInt(id) },
            data,
            select: USER_PUBLIC_SELECT,
          });

      const changes: Record<string, { before: unknown; after: unknown }> = {};
      if (updated.name !== user.name) {
        changes.name = { before: user.name, after: updated.name };
      }
      if (updated.email !== user.email) {
        changes.email = { before: user.email, after: updated.email };
      }
      if (updated.role !== user.role) {
        changes.role = { before: user.role, after: updated.role };
      }
      if (dto.is_active !== undefined && dto.is_active !== wasActive) {
        changes.is_active = { before: wasActive, after: dto.is_active };
      }
      if (dto.password) {
        changes.password = { before: '***', after: '*** (actualizada)' };
      }

      if (Object.keys(changes).length > 0) {
        await this.audit?.record({
          entity: 'users',
          entityId: updated.id,
          action: 'UPDATE',
          actor,
          description: `${updated.email} (${updated.role})`,
          changes,
        });
      }

      return UsersService.toPublicUser(updated);
    } catch (err) {
      if (UsersService.isUniqueViolation(err)) {
        throw new ConflictException('Ya existe un usuario con ese correo.');
      }
      throw err;
    }
  }

  async remove(id: number, requestingUserId: number, actor?: AuditActor) {
    if (id === requestingUserId) {
      throw new BadRequestException('No puedes eliminar tu propia cuenta.');
    }

    const user = await this.prisma.users.findUnique({
      where: { id: BigInt(id) },
    });

    if (!user) {
      throw new NotFoundException(`Usuario con ID ${id} no encontrado.`);
    }

    if (user.role === 'admin') {
      // Mismo bloqueo que en `update`: evita que dos eliminaciones simultáneas
      // de los dos últimos admins dejen el sistema sin ninguno.
      await this.prisma.$transaction(async (tx) => {
        const admins = await UsersService.countAdminsLocked(tx);
        if (admins <= 1) {
          throw new BadRequestException(
            'No se puede eliminar el último administrador del sistema.',
          );
        }
        await tx.users.delete({ where: { id: BigInt(id) } });
      });
    } else {
      await this.prisma.users.delete({ where: { id: BigInt(id) } });
    }

    await this.audit?.record({
      entity: 'users',
      entityId: user.id,
      action: 'DELETE',
      actor,
      description: `${user.email} (${user.role})`,
      changes: {
        name: { before: user.name, after: null },
        email: { before: user.email, after: null },
        role: { before: user.role, after: null },
      },
    });

    return { message: `Usuario "${user.name}" eliminado correctamente.` };
  }

  /**
   * Cuenta administradores tomando bloqueo de fila (`FOR UPDATE`) dentro de una
   * transacción. Prisma no expone locks en findMany, así que se usa SQL crudo;
   * el `SELECT` seguido de la escritura en la misma transacción serializa las
   * operaciones que podrían dejar la tabla sin administradores.
   */
  private static async countAdminsLocked(
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
      SELECT id FROM users WHERE role = 'admin' AND is_active = true FOR UPDATE`;
    return rows.length;
  }

  /** ¿El error es una violación de unicidad de Prisma (p. ej. email duplicado)? */
  private static isUniqueViolation(err: unknown): boolean {
    return (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    );
  }
}
