import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsPositive,
} from 'class-validator';
import { Type } from 'class-transformer';

export class AddAdendaOpinionsDto {
  @IsArray()
  @ArrayMinSize(1, {
    message: 'Debe seleccionar al menos una dependencia.',
  })
  @ArrayMaxSize(30, {
    message: 'No puede seleccionar más de 30 dependencias.',
  })
  @Type(() => Number)
  @IsInt({ each: true })
  @IsPositive({ each: true })
  dependencia_ids!: number[];
}
