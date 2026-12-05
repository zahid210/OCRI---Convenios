import { SimpleWorkbook, readXlsxBuffer } from './xlsx-builder';

describe('SimpleWorkbook / xlsx-builder', () => {
  it('genera un XLSX válido con escape XML, tonos, fila total y round-trip fiel', () => {
    const wb = new SimpleWorkbook();

    const ws = wb.addWorksheet('Resumen & "Datos"');
    ws.addTitleRow('REPORTE <OCRI>', "Subtítulo & 'Prueba'");
    ws.addHeaderRow(['Código', 'Estado', 'Cantidad']);
    ws.addDataRows([
      [
        { value: '001-2026', tone: 'bold' },
        { value: 'Vigente', tone: 'success' },
        { value: 3, tone: 'right' },
      ],
      [
        { value: '002-2026', tone: 'center' },
        { value: 'Por Vencer', tone: 'warning' },
        { value: 1, tone: 'right' },
      ],
    ]);
    ws.addTotalRow(['TOTAL', '', { value: 4, tone: 'right' }]);
    ws.setColumnWidth(1, 20);

    const buf = wb.toBuffer();
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.subarray(0, 2).toString()).toBe('PK');

    const parsed = readXlsxBuffer(buf);
    expect(parsed.sheetNames).toEqual(['Resumen & "Datos"']);

    const sheet = parsed.getWorksheet('Resumen & "Datos"');
    expect(sheet).toBeDefined();
    expect(sheet?.getCellText(1, 1)).toContain('REPORTE <OCRI>');
    expect(sheet?.getCellText(2, 1)).toBe('Código');
    expect(sheet?.getCellText(3, 1)).toBe('001-2026');
    expect(sheet?.getCellText(3, 2)).toBe('Vigente');
    expect(sheet?.getCellText(3, 3)).toBe('3');
    expect(sheet?.getCellText(4, 1)).toBe('002-2026');
    expect(sheet?.getCellText(5, 1)).toBe('TOTAL');
    expect(sheet?.getCellText(5, 3)).toBe('4');
  });

  it('elimina caracteres de control XML 1.0 y neutraliza prefijos de fórmula', () => {
    const wb = new SimpleWorkbook();
    const ws = wb.addWorksheet('Seguridad');
    ws.addHeaderRow(['Título', 'Fórmula']);
    ws.addDataRows([
      [{ value: 'Convenio\u000B\u000C Limpio' }, { value: '=CMD()' }],
    ]);

    const parsed = readXlsxBuffer(wb.toBuffer());
    const sheet = parsed.getWorksheet('Seguridad');
    expect(sheet?.getCellText(2, 1)).toBe('Convenio Limpio');
    expect(sheet?.getCellText(2, 2)).toBe("'=CMD()");
  });
});
