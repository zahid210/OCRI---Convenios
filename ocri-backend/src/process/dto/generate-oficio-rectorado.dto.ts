import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { MAX_OFICIO_HTML_LENGTH } from '../../common/sanitize-oficio-html';

export class GenerateOficioRectoradoDto {
  @IsString()
  @IsNotEmpty({ message: 'bodyHtml es requerido' })
  @MaxLength(MAX_OFICIO_HTML_LENGTH, {
    message: 'bodyHtml excede el tamaño permitido',
  })
  bodyHtml: string;

  @IsOptional()
  @IsString()
  @MaxLength(80, { message: 'oficio_number no debe exceder 80 caracteres' })
  oficio_number?: string;
}
