import { Body, Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { READ_ROLES } from '../auth/role-sets';
import { NotificationsService } from './notifications.service';
import { AcknowledgeNotificationsDto } from './dto/acknowledge-notifications.dto';

interface AuthenticatedRequest {
  user?: {
    id: number;
    email: string;
    role: string;
  };
}

@UseGuards(JwtAuthGuard)
@Roles(...READ_ROLES)
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Get()
  findAll(@Req() req: AuthenticatedRequest) {
    return this.notificationsService.findAll(req.user?.id, req.user?.role);
  }

  @Post('acknowledge')
  acknowledge(
    @Body() body: AcknowledgeNotificationsDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.notificationsService.acknowledge(
      req.user?.id ?? 0,
      body?.keys ?? [],
      req.user?.role,
    );
  }

  @Post('read-all')
  readAll(@Req() req: AuthenticatedRequest) {
    return this.notificationsService.readAll(req.user?.id ?? 0, req.user?.role);
  }

  @Post('reset-read')
  resetRead(@Req() req: AuthenticatedRequest) {
    return this.notificationsService.resetRead(
      req.user?.id ?? 0,
      req.user?.role,
    );
  }
}
