import {
  IsNotEmpty,
  IsString,
  IsOptional,
  IsInt,
  IsDateString,
  IsEmail,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform } from 'class-transformer';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CreateAgreementDto {
  @IsNotEmpty({ message: 'El asunto de la propuesta es obligatorio' })
  @IsString()
  @MaxLength(255, { message: 'title no debe exceder 255 caracteres' })
  @Transform(trim)
  title: string;

  /** Objeto / denominación completa de la propuesta */
  @IsOptional()
  @IsString()
  @MaxLength(255, { message: 'name no debe exceder 255 caracteres' })
  @Transform(trim)
  name?: string;

  /** Entidad Solicitante que remitió la propuesta a Rectorado */
  @IsOptional()
  @IsString()
  @MaxLength(255, { message: 'applicant_name no debe exceder 255 caracteres' })
  @Transform(trim)
  applicant_name?: string;

  @IsOptional()
  @IsEmail({}, { message: 'applicant_email debe ser un correo válido' })
  @MaxLength(255, {
    message: 'applicant_email no debe exceder 255 caracteres',
  })
  @Transform(trim)
  applicant_email?: string;

  /** Unidad orgánica solicitante (facultad, oficina, etc.) */
  @IsOptional()
  @IsString()
  @MaxLength(255, { message: 'applicant_unit no debe exceder 255 caracteres' })
  @Transform(trim)
  applicant_unit?: string;

  /** N° del Dictamen con que Rectorado deriva la solicitud a OCRI */
  @IsOptional()
  @IsString()
  @MaxLength(80, {
    message: 'rectorate_oficio_number no debe exceder 80 caracteres',
  })
  @Transform(trim)
  rectorate_oficio_number?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255, {
    message: 'resolution_number no debe exceder 255 caracteres',
  })
  @Transform(trim)
  resolution_number?: string;

  @IsNotEmpty({
    message: 'La institución contraparte de la propuesta es obligatoria',
  })
  @Transform(({ value }: { value: unknown }) => Number(value))
  @IsInt({ message: 'institution_id debe ser un número entero' })
  @Min(1, { message: 'institution_id debe ser mayor o igual a 1' })
  institution_id: number;

  @IsNotEmpty({ message: 'El tipo de convenio es obligatorio' })
  @Transform(({ value }: { value: unknown }) => Number(value))
  @IsInt({ message: 'agreement_type_id debe ser un número entero' })
  @Min(1, { message: 'agreement_type_id debe ser mayor o igual a 1' })
  agreement_type_id: number;

  @IsOptional()
  @IsDateString(
    {},
    { message: 'start_date debe ser una fecha en formato ISO (YYYY-MM-DD)' },
  )
  start_date?: string;

  @IsOptional()
  @IsDateString(
    {},
    { message: 'end_date debe ser una fecha en formato ISO (YYYY-MM-DD)' },
  )
  end_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000, { message: 'observations no debe exceder 5000 caracteres' })
  @Transform(trim)
  observations?: string;
}
