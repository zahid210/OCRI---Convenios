import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { VALID_TRANSITIONS } from '../../common/process.constants';

const PROCESS_STATUSES = Object.keys(VALID_TRANSITIONS);

export class FilterAgreementsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'page debe ser un número entero' })
  @Min(1)
  @Max(10000)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'per_page debe ser un número entero' })
  @Min(1)
  @Max(100)
  per_page?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  /** Ámbito del flujo: propuestas en trámite, convenios formalizados, en registro o en seguimiento */
  @IsOptional()
  @IsIn(['tramite', 'convenios', 'en_registro', 'registrados'])
  scope?: 'tramite' | 'convenios' | 'en_registro' | 'registrados';

  /** Estado exacto del proceso (RECEPCIONADA, OPINIONES_EN_CURSO, ...) */
  @IsOptional()
  @IsIn(PROCESS_STATUSES, {
    message: `process_status debe ser uno de: ${PROCESS_STATUSES.join(', ')}`,
  })
  process_status?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'institution_id debe ser un número entero' })
  @Min(1, { message: 'institution_id debe ser mayor o igual a 1' })
  institution_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'agreement_type_id debe ser un número entero' })
  @Min(1, { message: 'agreement_type_id debe ser mayor o igual a 1' })
  agreement_type_id?: number;
}
