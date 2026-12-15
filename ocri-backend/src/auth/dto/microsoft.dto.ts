import { IsString, Matches, MaxLength, MinLength } from 'class-validator';

/** Valores aleatorios base64url generados por el proxy (state, nonce, PKCE). */
const B64URL = /^[A-Za-z0-9_-]+$/;

export class MicrosoftAuthorizeDto {
  @IsString()
  @MinLength(32)
  @MaxLength(128)
  @Matches(B64URL)
  state!: string;

  @IsString()
  @MinLength(32)
  @MaxLength(128)
  @Matches(B64URL)
  nonce!: string;

  // PKCE S256: SHA-256 en base64url = 43 caracteres.
  @IsString()
  @MinLength(43)
  @MaxLength(43)
  @Matches(B64URL)
  code_challenge!: string;
}

export class MicrosoftExchangeDto {
  @IsString()
  @MinLength(10)
  @MaxLength(4096)
  code!: string;

  // RFC 7636: code_verifier de 43 a 128 caracteres.
  @IsString()
  @MinLength(43)
  @MaxLength(128)
  @Matches(B64URL)
  code_verifier!: string;

  @IsString()
  @MinLength(32)
  @MaxLength(128)
  @Matches(B64URL)
  nonce!: string;
}
