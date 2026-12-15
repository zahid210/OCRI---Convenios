import {
  EXPIRATION_WARNING_DAYS,
  deriveTemporalStatus,
  serializeBigInt,
  toUtcCalendarNoon,
  toUtcDateOnly,
  utcToday,
  validateTransition,
} from './process.constants';
import { BadRequestException } from '@nestjs/common';

describe('process.constants', () => {
  describe('validateTransition', () => {
    it('permite transiciones declaradas', () => {
      expect(() => validateTransition('SUSCRITO', 'REGISTRADO')).not.toThrow();
      expect(() =>
        validateTransition('PUBLICADO', 'EN_SEGUIMIENTO'),
      ).not.toThrow();
    });

    it('rechaza transiciones inválidas', () => {
      expect(() => validateTransition('RECEPCIONADA', 'REGISTRADO')).toThrow(
        BadRequestException,
      );
    });

    it('rechaza transiciones desde estados finales', () => {
      expect(() =>
        validateTransition('SEGUIMIENTO_CONCLUIDO', 'PUBLICADO'),
      ).toThrow(BadRequestException);
    });

    it('rechaza estados desconocidos', () => {
      expect(() => validateTransition('NO_EXISTE', 'REGISTRADO')).toThrow(
        BadRequestException,
      );
    });
  });

  describe('serializeBigInt', () => {
    it('convierte BigInt anidados a number', () => {
      const out = serializeBigInt({
        id: 1n,
        nested: { x: 2n },
        arr: [3n, 4n],
        texto: 'a',
      });
      expect(out).toEqual({ id: 1, nested: { x: 2 }, arr: [3, 4], texto: 'a' });
    });

    it('devuelve escalares intactos', () => {
      expect(serializeBigInt(42)).toBe(42);
      expect(serializeBigInt('x')).toBe('x');
      expect(serializeBigInt(null)).toBeNull();
    });
  });

  describe('deriveTemporalStatus', () => {
    const relative = (days: number) => {
      const base = utcToday();
      base.setUTCDate(base.getUTCDate() + days);
      return base;
    };

    it('sin fecha → SIN_FECHA sin días restantes', () => {
      expect(deriveTemporalStatus(null)).toEqual({
        temporal_status: 'SIN_FECHA',
        days_remaining: null,
      });
      expect(deriveTemporalStatus(undefined)).toEqual({
        temporal_status: 'SIN_FECHA',
        days_remaining: null,
      });
    });

    it('fecha pasada → VENCIDO', () => {
      const { temporal_status, days_remaining } = deriveTemporalStatus(
        relative(-1),
      );
      expect(temporal_status).toBe('VENCIDO');
      expect(days_remaining).toBeLessThan(0);
    });

    it('hoy en medianoche UTC → POR_VENCER (0 días exactos)', () => {
      const res = deriveTemporalStatus(relative(0));
      expect(res.temporal_status).toBe('POR_VENCER');
      expect(res.days_remaining).toBe(0);
    });

    it('dentro del umbral → POR_VENCER', () => {
      expect(
        deriveTemporalStatus(relative(EXPIRATION_WARNING_DAYS)).temporal_status,
      ).toBe('POR_VENCER');
    });

    it('más allá del umbral → VIGENTE', () => {
      expect(
        deriveTemporalStatus(relative(EXPIRATION_WARNING_DAYS + 1))
          .temporal_status,
      ).toBe('VIGENTE');
    });

    it('no cambia de día ni vence antes de tiempo entre 19:00 y 23:59 hora Lima (00:00–04:59 UTC del día siguiente)', () => {
      const endDec15 = toUtcDateOnly('2026-12-15');
      // 19:00:00 America/Lima = 00:00:00 UTC del 16 de diciembre
      const lima1900 = new Date('2026-12-16T00:00:00.000Z');
      // 23:59:59 America/Lima = 04:59:59 UTC del 16 de diciembre
      const lima2359 = new Date('2026-12-16T04:59:59.000Z');
      // 00:00:00 America/Lima del 16 = 05:00:00 UTC del 16 de diciembre
      const limaNextDay0000 = new Date('2026-12-16T05:00:00.000Z');

      expect(utcToday(lima1900).toISOString()).toBe('2026-12-15T00:00:00.000Z');
      expect(utcToday(lima2359).toISOString()).toBe('2026-12-15T00:00:00.000Z');
      expect(utcToday(limaNextDay0000).toISOString()).toBe(
        '2026-12-16T00:00:00.000Z',
      );

      expect(deriveTemporalStatus(endDec15, lima1900)).toEqual({
        temporal_status: 'POR_VENCER',
        days_remaining: 0,
      });
      expect(deriveTemporalStatus(endDec15, lima2359)).toEqual({
        temporal_status: 'POR_VENCER',
        days_remaining: 0,
      });
      expect(deriveTemporalStatus(endDec15, limaNextDay0000)).toEqual({
        temporal_status: 'VENCIDO',
        days_remaining: -1,
      });
    });
  });

  describe('toUtcDateOnly y toUtcCalendarNoon', () => {
    it('normaliza cadenas YYYY-MM-DD y Date a medianoche UTC exacta', () => {
      expect(toUtcDateOnly('2026-12-15').toISOString()).toBe(
        '2026-12-15T00:00:00.000Z',
      );
      expect(
        toUtcDateOnly(new Date('2026-12-15T23:59:59.000Z')).toISOString(),
      ).toBe('2026-12-15T00:00:00.000Z');
    });

    it('ancla fechas calendario al mediodía UTC para evitar corrimientos en UTC-5', () => {
      const noon = toUtcCalendarNoon('2026-12-15');
      expect(noon.toISOString()).toBe('2026-12-15T12:00:00.000Z');
      const formattedInLima = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Lima',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(noon);
      expect(formattedInLima).toBe('2026-12-15');
    });
  });
});
