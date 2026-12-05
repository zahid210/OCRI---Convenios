import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Put,
  Param,
  Delete,
  Query,
  Req,
  UseInterceptors,
  UploadedFiles,
  BadRequestException,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { AgreementsService } from './agreements.service';
import { CreateAgreementDto } from './dto/create-agreement.dto';
import { UpdateAgreementDto } from './dto/update-agreement.dto';
import { FilterAgreementsDto } from './dto/filter-agreements.dto';
import { SearchAgreementsDto } from './dto/search-agreements.dto';
import { ParsePositiveIntPipe } from '../common/pipes/parse-positive-int.pipe';
import { Roles } from '../auth/decorators/roles.decorator';
import { FLOW_ROLES, CREATOR_ROLES, READ_ROLES } from '../auth/role-sets';
import { safeMulterOptions, UploadFile } from '../common/uploads.config';

interface AuthenticatedRequest {
  user?: {
    id: number;
    email: string;
    role: string;
  };
}

@Controller('agreements')
export class AgreementsController {
  constructor(private readonly agreementsService: AgreementsService) {}

  @Roles(...READ_ROLES)
  @Get('lookups/institutions')
  getInstitutions() {
    return this.agreementsService.getInstitutionsLookup();
  }

  @Get('lookups/types')
  getAgreementTypes() {
    return this.agreementsService.getAgreementTypesLookup();
  }

  @Roles(...READ_ROLES)
  @Get()
  findAll(
    @Query() filters: FilterAgreementsDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.agreementsService.findAll(filters, req.user?.role);
  }

  @Roles(...READ_ROLES)
  @Get('search')
  searchAgreements(
    @Query() query: SearchAgreementsDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.agreementsService.search(query.q, req.user?.role);
  }

  /** Semáforo de convenios registrados y vigentes */
  @Roles(...READ_ROLES)
  @Get('expiration-tracking')
  getExpirationTracking(@Req() req: AuthenticatedRequest) {
    return this.agreementsService.getExpirationTracking(req.user?.role);
  }

  @Roles(...READ_ROLES)
  @Get(':id')
  findOne(
    @Param('id', ParsePositiveIntPipe) id: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.agreementsService.findOne(id, req.user?.role);
  }

  /**
   * E1 · OCRI registra la solicitud de propuesta recibida de Rectorado.
   * Adjuntos opcionales: dictamen (Dictamen) y documentos_origen (Documentos de Origen, múltiples).
   */
  @Roles(...CREATOR_ROLES)
  @Post()
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'dictamen', maxCount: 1 },
        { name: 'documentos_origen', maxCount: 20 },
      ],
      safeMulterOptions(),
    ),
  )
  create(
    @Body() createAgreementDto: CreateAgreementDto,
    @Req() req: AuthenticatedRequest,
    @UploadedFiles()
    files?: {
      dictamen?: UploadFile[];
      documentos_origen?: UploadFile[];
    },
  ) {
    if (!files?.dictamen?.length) {
      throw new BadRequestException(
        'Debe adjuntar el Dictamen de Rectorado para registrar la propuesta.',
      );
    }
    return this.agreementsService.create(createAgreementDto, files, req.user);
  }

  @Roles(...FLOW_ROLES)
  @Patch(':id')
  update(
    @Param('id', ParsePositiveIntPipe) id: number,
    @Body() updateAgreementDto: UpdateAgreementDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.agreementsService.update(id, updateAgreementDto, req.user);
  }

  @Roles(...FLOW_ROLES)
  @Put(':id')
  updatePut(
    @Param('id', ParsePositiveIntPipe) id: number,
    @Body() updateAgreementDto: UpdateAgreementDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.agreementsService.update(id, updateAgreementDto, req.user);
  }

  @Roles('admin')
  @Delete(':id')
  remove(
    @Param('id', ParsePositiveIntPipe) id: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.agreementsService.remove(id, req.user);
  }

  @Roles('admin')
  @Delete('documents/:docId')
  removeAgreementDocument(
    @Param('docId', ParsePositiveIntPipe) docId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.agreementsService.removeAgreementDocument(docId, req.user);
  }
}
