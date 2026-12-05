import { Controller, Get, Param, Post, Query } from '@nestjs/common';
import { Roles } from '../auth/decorators/roles.decorator';
import { DocumentTypesService } from './document-types.service';
import { FilterDocumentTypesDto } from './dto/filter-document-types.dto';
import { ParsePositiveIntPipe } from '../common/pipes/parse-positive-int.pipe';

@Controller('document-types')
export class DocumentTypesController {
  constructor(private readonly documentTypesService: DocumentTypesService) {}

  // Lectura de catálogo: abierta a cualquier usuario autenticado (B8-3). No hay
  // confinamiento por rol porque un tipo de documento no revela datos de
  // convenios; solo las mutaciones exigen admin.
  @Get()
  findAll(@Query() filterDto: FilterDocumentTypesDto) {
    return this.documentTypesService.findAll(filterDto.direction);
  }

  // ParseIntPipe: un id no numérico (/document-types/abc) llegaba como NaN y
  // `BigInt(NaN)` en Prisma lanzaba RangeError → 500. Ahora responde 400.
  @Get(':id')
  findOne(@Param('id', ParsePositiveIntPipe) id: number) {
    return this.documentTypesService.findOne(id);
  }

  @Roles('admin')
  @Post('seed')
  seed() {
    return this.documentTypesService.seed();
  }
}
