import {
  DB_POOL_DEFAULT,
  DB_POOL_MAX_LIMIT,
  DB_POOL_MIN,
  resolvePoolLimit,
  sanitizeSlowQuery,
} from './prisma.service';

describe('PrismaService helpers', () => {
  describe('resolvePoolLimit', () => {
    it('usa el valor por defecto cuando no está definido o está vacío', () => {
      const warn = jest.fn();
      expect(resolvePoolLimit(undefined, warn)).toBe(DB_POOL_DEFAULT);
      expect(resolvePoolLimit('', warn)).toBe(DB_POOL_DEFAULT);
      expect(resolvePoolLimit('   ', warn)).toBe(DB_POOL_DEFAULT);
      expect(warn).not.toHaveBeenCalled();
    });

    it('acepta enteros dentro del rango [5, 50]', () => {
      const warn = jest.fn();
      expect(resolvePoolLimit('5', warn)).toBe(5);
      expect(resolvePoolLimit('25', warn)).toBe(25);
      expect(resolvePoolLimit('50', warn)).toBe(50);
      expect(warn).not.toHaveBeenCalled();
    });

    it('ajusta al rango [5, 50] con advertencia cuando se sale de los límites', () => {
      const warn = jest.fn();
      expect(resolvePoolLimit('0', warn)).toBe(DB_POOL_MIN);
      expect(resolvePoolLimit('-3', warn)).toBe(DB_POOL_MIN);
      expect(resolvePoolLimit('4', warn)).toBe(DB_POOL_MIN);
      expect(resolvePoolLimit('100', warn)).toBe(DB_POOL_MAX_LIMIT);
      expect(warn).toHaveBeenCalledTimes(4);
    });

    it('vuelve al valor por defecto con advertencia ante valores no enteros', () => {
      const warn = jest.fn();
      expect(resolvePoolLimit('abc', warn)).toBe(DB_POOL_DEFAULT);
      expect(resolvePoolLimit('12.5', warn)).toBe(DB_POOL_DEFAULT);
      expect(warn).toHaveBeenCalledTimes(2);
    });
  });

  describe('sanitizeSlowQuery', () => {
    it('compacta espacios y redacta literales simples sin exponer datos', () => {
      const sql = `
        SELECT id, email
        FROM users
        WHERE email = 'secreto@uncp.edu.pe' AND note = 'O''Brien'
      `;
      expect(sanitizeSlowQuery(sql)).toBe(
        "SELECT id, email FROM users WHERE email = '?' AND note = '?'",
      );
    });

    it('trunca consultas extensas a un máximo controlado', () => {
      const longSql = `SELECT ${'a, '.repeat(250)}id FROM agreements`;
      const result = sanitizeSlowQuery(longSql);
      expect(result.endsWith('...')).toBe(true);
      expect(result.length).toBeLessThanOrEqual(503);
    });
  });
});
