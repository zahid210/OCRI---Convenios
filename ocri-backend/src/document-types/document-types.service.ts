import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, document_direction } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DOCUMENT_TYPES } from '../catalogs/catalogs.data';
import { serializeBigInt } from '../common/process.constants';

const DOC_TYPES_CACHE_TTL_MS = 5 * 60 * 1000;

@Injectable()
export class DocumentTypesService {
  private readonly listCache = new Map<
    string,
    { data: unknown; expiresAt: number }
  >();

  constructor(private readonly prisma: PrismaService) {}

  invalidateCache(): void {
    this.listCache.clear();
  }

  async findAll(direction?: document_direction) {
    const cacheKey = direction ?? '__ALL__';
    const cached = this.listCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }

    const where: Prisma.document_typesWhereInput = {};
    if (direction) {
      where.direction = direction;
    }

    const data = await this.prisma.document_types.findMany({
      where,
      orderBy: { code: 'asc' },
    });

    const serialized = serializeBigInt(data);
    this.listCache.set(cacheKey, {
      data: serialized,
      expiresAt: Date.now() + DOC_TYPES_CACHE_TTL_MS,
    });
    return serialized;
  }

  async findOne(id: number) {
    const docType = await this.prisma.document_types.findUnique({
      where: { id: BigInt(id) },
    });

    if (!docType) {
      throw new NotFoundException(`Tipo de documento #${id} no encontrado`);
    }

    return serializeBigInt(docType);
  }

  async seed() {
    // Tipado explícito: así `direction` es el enum de Prisma y no se degrada a
    // `string`, evitando un cast `any` (y su supresión de lint) en el upsert.
    //
    // Mismo criterio que `CatalogsService.seedAll` (B8-2): en una fila existente
    // se alinean nombre/dirección con el catálogo canónico, para que ambas rutas
    // de seed (`POST /document-types/seed` y `POST /catalogs/seed`) dejen el
    // mismo estado. `is_active` NO se toca (desactivar un tipo es una decisión
    // operativa que el seed no debe revertir).
    for (const t of DOCUMENT_TYPES) {
      await this.prisma.document_types.upsert({
        where: { code: t.code },
        update: { name: t.name, direction: t.direction },
        create: {
          code: t.code,
          name: t.name,
          direction: t.direction,
          is_active: true,
        },
      });
    }

    this.invalidateCache();
    return this.findAll();
  }
}
