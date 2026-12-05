import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class EvaluateDeliverableDto {
  @IsIn(['APPROVED', 'OBSERVED'], {
    message: 'decision debe ser APPROVED o OBSERVED',
  })
  decision: 'APPROVED' | 'OBSERVED';

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'observations no debe exceder 2000 caracteres' })
  observations?: string;
}
