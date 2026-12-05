import { IsOptional, IsString, MaxLength } from 'class-validator';

export class CancelAdendaDto {
  @IsOptional()
  @IsString({ message: 'reason debe ser texto' })
  @MaxLength(400, { message: 'reason no debe exceder 400 caracteres' })
  reason?: string;
}
