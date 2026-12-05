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
import { CREATOR_ROLES, FLOW_ROLES, READ_ROLES } from '../auth/role-sets';
import { Roles } from '../auth/decorators/roles.decorator';
import { ParsePositiveIntPipe } from '../common/pipes/parse-positive-int.pipe';
import { CreateInstitutionDto } from './dto/create-institution.dto';
import { FilterInstitutionsDto } from './dto/filter-institutions.dto';
import { SearchQueryDto } from './dto/search-query.dto';
import { UpdateInstitutionDto } from './dto/update-institution.dto';
import { InstitutionsService } from './institutions.service';

/** req.user lo inyecta el JwtAuthGuard (mismo shape que en el resto de módulos). */
interface AuthenticatedRequest {
  user?: { id: number; email: string; role: string };
}

@UseGuards(JwtAuthGuard)
@Controller('institutions')
export class InstitutionsController {
  constructor(private readonly institutionsService: InstitutionsService) {}

  // El asistente registra instituciones aliadas desde /propuestas/create.
  @Roles(...CREATOR_ROLES)
  @Post()
  create(
    @Body() createDto: CreateInstitutionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.institutionsService.create(createDto, req.user);
  }

  @Roles(...READ_ROLES)
  @Get()
  findAll(
    @Query() filterDto: FilterInstitutionsDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.institutionsService.findAll(filterDto, req.user?.role);
  }

  @Roles(...READ_ROLES)
  @Get('search')
  search(@Query() query: SearchQueryDto) {
    return this.institutionsService.search(query.q);
  }

  /** Autocompletado por nombre para el registro de propuestas (solo nombre). */
  @Get('autocomplete')
  autocomplete(@Query() query: SearchQueryDto) {
    return this.institutionsService.autocomplete(query.q);
  }

  @Get('countries')
  getCountries() {
    return this.institutionsService.getCountries();
  }

  @Get('types')
  getTypes() {
    return this.institutionsService.getTypes();
  }

  @Roles(...READ_ROLES)
  @Get(':id')
  findOne(
    @Param('id', ParsePositiveIntPipe) id: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.institutionsService.findOne(id, req.user?.role);
  }

  @Roles(...FLOW_ROLES)
  @Patch(':id')
  update(
    @Param('id', ParsePositiveIntPipe) id: number,
    @Body() updateDto: UpdateInstitutionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.institutionsService.update(id, updateDto, req.user);
  }

  @Roles(...FLOW_ROLES)
  @Put(':id')
  updatePut(
    @Param('id', ParsePositiveIntPipe) id: number,
    @Body() updateDto: UpdateInstitutionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.institutionsService.update(id, updateDto, req.user);
  }

  @Roles(...FLOW_ROLES)
  @Delete(':id')
  remove(
    @Param('id', ParsePositiveIntPipe) id: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.institutionsService.remove(id, req.user);
  }
}
