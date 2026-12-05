import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class RequestReportDto {
  @IsIn(['INFORME_SEMESTRAL', 'INFORME_FINAL'], {
    message: 'type debe ser INFORME_SEMESTRAL o INFORME_FINAL',
  })
  type: 'INFORME_SEMESTRAL' | 'INFORME_FINAL';

  @IsOptional()
  @IsString()
  @MaxLength(50, { message: 'period no debe exceder 50 caracteres' })
  period?: string;
}
