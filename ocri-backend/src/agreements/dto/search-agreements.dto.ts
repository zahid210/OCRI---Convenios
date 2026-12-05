import { IsOptional, IsString, MaxLength } from 'class-validator';

export class SearchAgreementsDto {
  @IsOptional()
  @IsString({ message: 'q debe ser texto' })
  @MaxLength(200, { message: 'q no debe exceder 200 caracteres' })
  q?: string;
}
