import { IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';

export class CreateDependenciaDto {
  @IsNotEmpty()
  @IsString()
  @MaxLength(30)
  @Matches(/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,29}$/, {
    message:
      'code solo admite letras, números, guiones y puntos (sin ".." ni punto inicial)',
  })
  code: string;

  @IsNotEmpty()
  @IsString()
  @MaxLength(255)
  @Matches(/^[\w.\-(),/&:"' °º\u00A0-\u017F]+$/, {
    message: 'name contiene caracteres no permitidos',
  })
  name: string;
}
