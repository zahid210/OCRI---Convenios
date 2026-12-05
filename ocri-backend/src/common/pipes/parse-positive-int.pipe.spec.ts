import { ArgumentMetadata, BadRequestException } from '@nestjs/common';
import { ParsePositiveIntPipe } from './parse-positive-int.pipe';

describe('ParsePositiveIntPipe', () => {
  const pipe = new ParsePositiveIntPipe();
  const meta: ArgumentMetadata = { type: 'param', data: 'agreementId' };

  it('acepta enteros positivos ya transformados a number por ValidationPipe', () => {
    expect(pipe.transform(1, meta)).toBe(1);
    expect(pipe.transform(42, meta)).toBe(42);
    expect(pipe.transform(Number.MAX_SAFE_INTEGER, meta)).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  it('acepta strings numéricos positivos', () => {
    expect(pipe.transform('1', meta)).toBe(1);
    expect(pipe.transform(' 42 ', meta)).toBe(42);
  });

  it.each([
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])('rechaza number inválido: %p', (invalid) => {
    expect(() => pipe.transform(invalid, meta)).toThrow(BadRequestException);
  });

  it.each(['', '0', '-5', '1.5', 'abc', '12abc', '99999999999999999999'])(
    'rechaza string inválido: %p',
    (invalid) => {
      expect(() => pipe.transform(invalid, meta)).toThrow(BadRequestException);
    },
  );
});
