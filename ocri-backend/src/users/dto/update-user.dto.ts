import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { USER_ROLES } from './create-user.dto';
import {
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_LENGTH,
} from '../../auth/auth.constants';
import { MaxByteLength } from '../../common/validators/max-byte-length.decorator';

export class UpdateUserDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'El nombre no puede quedar vacío' })
  @MaxLength(255)
  name?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail({}, { message: 'El correo no es válido' })
  email?: string;

  @IsOptional()
  @IsIn(USER_ROLES, { message: 'Rol inválido' })
  role?: string;

  @IsOptional()
  @IsString()
  @MinLength(PASSWORD_MIN_LENGTH, {
    message: `La contraseña debe tener al menos ${PASSWORD_MIN_LENGTH} caracteres`,
  })
  @MaxByteLength(PASSWORD_MAX_BYTES, {
    message: `La contraseña no puede exceder ${PASSWORD_MAX_BYTES} bytes`,
  })
  @Matches(/\S/, {
    message: 'La contraseña no puede contener solo espacios en blanco',
  })
  password?: string;

  /** Habilita o deshabilita el ingreso de la cuenta (conserva el historial). */
  @IsOptional()
  @IsBoolean({ message: 'El estado debe ser verdadero o falso' })
  is_active?: boolean;
}
