/** Escapa caracteres sensibles antes de inyectar en el HTML de la plantilla. */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildOficioImgHtml(uri: string, alt: string): string {
  return uri ? `<img src="${uri}" alt="${alt}"/>` : '';
}

/**
 * Encabezado institucional + epígrafe compartido por todos los oficios
 * (opinión, Rectorado y solicitud). Completamente editable en la vista previa.
 */
export function buildOficioHeaderHtml(assets: {
  logoIzq: string;
  logoDer: string;
}): string {
  return `
      <div class="header-table">
        <div class="header-logo-left">${buildOficioImgHtml(assets.logoIzq, 'Logo UNCP')}</div>
        <div class="header-text">
          <p class="univ-name">UNIVERSIDAD NACIONAL DEL CENTRO DEL PERU</p>
          <p class="office-name">OFICINA DE COOPERACION Y RELACIONES INTERNACIONALES</p>
        </div>
        <div class="header-logo-right">${buildOficioImgHtml(assets.logoDer, 'Logo OCRI')}</div>
      </div>
      <div class="epigraph">
        "A&ntilde;o de la Recuperaci&oacute;n y Consolidaci&oacute;n de la Econom&iacute;a Peruana"
      </div>`;
}

/**
 * Bloque de firma y sello compartido por todos los oficios. Completamente
 * editable para permitir encargaturas o cambios de titular sin tocar código.
 */
export function buildOficioSignatureHtml(firmaSello: string): string {
  return `
      <div class="signature-section">
        <div class="signature-box">
          ${firmaSello ? `<div class="signature-img">${buildOficioImgHtml(firmaSello, 'Firma y sello')}</div>` : ''}
          <div class="signature-line">
            <p class="signature-name">ANA MARIA HUACAYCHUCO RUIZ</p>
            <p class="signature-title">Jefe de Cooperaci&oacute;n y Relaciones Internacionales</p>
          </div>
        </div>
      </div>`;
}

/**
 * Construye el listado de la sección "Referencia:" del oficio a Rectorado a
 * partir de los documentos realmente procesados del convenio. Se listan los
 * NOMBRES de los documentos (el archivo original sin extensión), en el orden
 * en que fueron incorporados al trámite (id ascendente = cronológico).
 */
export function buildOficioRectoradoReferencia(
  documentos: Array<{
    original_name: string | null;
    file_path: string;
  }>,
): string {
  const nombres: string[] = [];

  for (const doc of documentos) {
    const base = doc.original_name ?? doc.file_path.split('/').pop() ?? '';
    const nombre = base.replace(/\.[^.]+$/, '').trim();
    if (nombre) nombres.push(nombre);
  }

  return nombres.map((n) => escapeHtml(n)).join(', ');
}
