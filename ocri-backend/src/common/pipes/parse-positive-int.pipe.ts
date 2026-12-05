import {
  ArgumentMetadata,
  BadRequestException,
  Injectable,
  PipeTransform,
} from '@nestjs/common';

/**
 * Valida que un parámetro de ruta sea un entero positivo seguro (>= 1 y <= MAX_SAFE_INTEGER),
 * evitando valores negativos u overflows que llegarían como errores 500 a `BigInt(...)` / MariaDB.
 */
@Injectable()
export class ParsePositiveIntPipe implements PipeTransform<
  string | number,
  number
> {
  transform(value: string | number, metadata: ArgumentMetadata): number {
    const paramName = metadata.data ?? 'id';

    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new BadRequestException(
          `El parámetro "${paramName}" debe ser un entero positivo.`,
        );
      }
      return value;
    }

    if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) {
      throw new BadRequestException(
        `El parámetro "${paramName}" debe ser un entero positivo.`,
      );
    }

    const parsed = Number(value.trim());
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new BadRequestException(
        `El parámetro "${paramName}" debe ser un entero positivo válido.`,
      );
    }
    return parsed;
  }
}
