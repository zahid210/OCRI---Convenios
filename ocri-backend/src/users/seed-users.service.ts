import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as bcrypt from 'bcrypt';

import { PrismaService } from '../prisma/prisma.service';
import { BCRYPT_ROUNDS } from '../auth/auth.constants';
import { DEFAULT_OCRI_EMAIL, getAuthMode } from '../auth/auth-config';

/**
 * Sincroniza la cuenta única institucional de la oficina OCRI desde el entorno
 * (`SEED_ADMIN_EMAIL`, por defecto `cooperacionyrelacionesinternacionales@uncp.edu.pe`).
 *
 * - En `AUTH_MODE=microsoft` basta definir el correo (o usar el valor por
 *   defecto): no requiere contraseña local.
 * - En `AUTH_MODE=local` o `hybrid`, si `SEED_ADMIN_PASSWORD` está definida,
 *   sincroniza la contraseña de la cuenta (solo la reescribe si difiere).
 */
@Injectable()
export class SeedUsersService implements OnModuleInit {
  private readonly logger = new Logger(SeedUsersService.name);

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    const officeEmail = (process.env.SEED_ADMIN_EMAIL || DEFAULT_OCRI_EMAIL)
      .trim()
      .toLowerCase();
    const officeName = (process.env.SEED_ADMIN_NAME || 'OCRI - UNCP').trim();

    if (process.env.SEED_ADMIN_PASSWORD) {
      await this.upsertWithPassword(
        process.env.SEED_ADMIN_PASSWORD,
        officeEmail,
        officeName,
      );
      return;
    }

    if (getAuthMode() === 'microsoft') {
      await this.ensureSsoOfficeAccount(officeEmail, officeName);
    }
  }

  private async ensureSsoOfficeAccount(
    email: string,
    name: string,
  ): Promise<void> {
    const existing = await this.prisma.users.findUnique({
      where: { email },
      select: { id: true, role: true, is_active: true },
    });
    if (existing && existing.role === 'admin' && existing.is_active) {
      this.logger.log(`Cuenta institucional SSO (${email}) ya configurada`);
      return;
    }
    await this.prisma.users.upsert({
      where: { email },
      update: {
        name,
        role: 'admin',
        is_active: true,
        updated_at: new Date(),
      },
      create: {
        name,
        email,
        password: null,
        role: 'admin',
        is_active: true,
        created_at: new Date(),
        updated_at: new Date(),
      },
    });
    this.logger.log(
      `Cuenta institucional SSO (${email}) habilitada desde el entorno`,
    );
  }

  private async upsertWithPassword(
    rawPassword: string,
    email: string,
    name: string,
  ): Promise<void> {
    const existing = await this.prisma.users.findUnique({
      where: { email },
      select: { password: true, is_active: true },
    });

    if (
      existing?.password &&
      existing.is_active !== false &&
      (await bcrypt.compare(rawPassword, existing.password))
    ) {
      this.logger.log(`Cuenta institucional (${email}) ya sincronizada`);
      return;
    }

    const password = await bcrypt.hash(rawPassword, BCRYPT_ROUNDS);
    await this.prisma.users.upsert({
      where: { email },
      update: {
        name,
        role: 'admin',
        is_active: true,
        password,
        token_version: { increment: 1 },
        password_changed_at: new Date(),
        updated_at: new Date(),
      },
      create: {
        name,
        email,
        password,
        role: 'admin',
        is_active: true,
        password_changed_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      },
    });
    this.logger.log(`Cuenta institucional (${email}) sincronizada desde .env`);
  }
}
