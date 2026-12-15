import { Module } from '@nestjs/common';
import { UsersService } from './users.service';
import { SeedUsersService } from './seed-users.service';
import { AuditModule } from '../audit/audit.module';

// OCRI opera con una única cuenta institucional compartida (sin gestión de
// roles ni múltiples usuarios), por lo que no se exponen endpoints /api/users.
@Module({
  imports: [AuditModule],
  controllers: [],
  providers: [UsersService, SeedUsersService],
  exports: [UsersService],
})
export class UsersModule {}
