import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { FLOW_ROLES } from '../auth/role-sets';
import { Roles } from '../auth/decorators/roles.decorator';
import { DependenciasService } from './dependencias.service';
import { ParsePositiveIntPipe } from '../common/pipes/parse-positive-int.pipe';
import { CreateDependenciaDto } from './dto/create-dependencia.dto';
import { FilterDependenciasDto } from './dto/filter-dependencias.dto';
import { UpdateDependenciaDto } from './dto/update-dependencia.dto';

/** req.user lo inyecta el JwtAuthGuard (mismo shape que en el resto de módulos). */
interface AuthenticatedRequest {
  user?: {
    id: number;
    email: string;
    role: string;
  };
}

@UseGuards(JwtAuthGuard)
@Controller('dependencias')
export class DependenciasController {
  constructor(private readonly dependenciasService: DependenciasService) {}

  @Roles(...FLOW_ROLES)
  @Post()
  create(@Body() dto: CreateDependenciaDto, @Req() req: AuthenticatedRequest) {
    return this.dependenciasService.create(dto, req.user);
  }

  @Roles(...FLOW_ROLES)
  @Get()
  findAll(@Query() filters: FilterDependenciasDto) {
    return this.dependenciasService.findAll({
      search: filters.search,
    });
  }

  @Roles(...FLOW_ROLES)
  @Get('default-opinions')
  getDefaultOpinionTargets() {
    return this.dependenciasService.getDefaultOpinionTargets();
  }

  @Roles('admin')
  @Post('seed')
  seed(@Req() req: AuthenticatedRequest) {
    return this.dependenciasService.seed(req.user);
  }

  @Roles(...FLOW_ROLES)
  @Get(':id')
  findOne(@Param('id', ParsePositiveIntPipe) id: number) {
    return this.dependenciasService.findOne(id);
  }

  @Roles(...FLOW_ROLES)
  @Patch(':id')
  update(
    @Param('id', ParsePositiveIntPipe) id: number,
    @Body() dto: UpdateDependenciaDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.dependenciasService.update(id, dto, req.user);
  }

  @Roles(...FLOW_ROLES)
  @Put(':id')
  updatePut(
    @Param('id', ParsePositiveIntPipe) id: number,
    @Body() dto: UpdateDependenciaDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.dependenciasService.update(id, dto, req.user);
  }

  @Roles(...FLOW_ROLES)
  @Delete(':id')
  remove(
    @Param('id', ParsePositiveIntPipe) id: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.dependenciasService.remove(id, req.user);
  }
}
