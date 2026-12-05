import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Devuelve la última parte de una ruta (basename). Si `value` es null/undefined
 * o vacío, devuelve `fallback`. Útil para mostrar el nombre legible de un
 * documento cuyo `original_name` o `file_path` puede contener subcarpetas
 * (p. ej. "2026/001-2O23/expediente-tecnico.pdf" -> "expediente-tecnico.pdf").
 */
export function fileName(
  value: string | null | undefined,
  fallback = "",
): string {
  if (!value) return fallback;
  const base = value.split("/").pop()?.split("\\").pop() || value;
  return base || fallback;
}

/**
 * Formatea una fecha calendario (@db.Date, YYYY-MM-DD...) en dd/mm/aaaa
 * sin desfase de zona horaria.
 */
export function formatDateUtc(
  value: string | Date | null | undefined,
  fallback = "—",
): string {
  if (!value) return fallback;
  if (typeof value === "string") {
    const m = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  }
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return fallback;
  return d.toLocaleDateString("es-PE", { timeZone: "UTC" });
}

/**
 * Formatea un timestamp (@db.Timestamp(0)) en dd/mm/aaaa usando la zona
 * horaria oficial de Perú (America/Lima, UTC-5).
 */
export function formatDateLima(
  value: string | Date | null | undefined,
  fallback = "—",
): string {
  if (!value) return fallback;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return fallback;
  return d.toLocaleDateString("es-PE", { timeZone: "America/Lima" });
}

/** Devuelve el código oficial del convenio si existe (`tramite_code` o `resolution_number`). */
export function getAgreementCode(a: {
  tramite_code?: string | null;
  resolution_number?: string | null;
}): string | null {
  const code = (a.tramite_code || a.resolution_number || "").trim();
  return code || null;
}

/** Año calendario actual en hora oficial de Perú (America/Lima, UTC-5). */
export function currentLimaYear(now = new Date()): number {
  return Number(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Lima",
      year: "numeric",
    }).format(now),
  );
}

/** Fecha calendario actual en hora oficial de Perú (`YYYY-MM-DD`). */
export function todayIsoLima(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Lima",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Normaliza el código oficial del convenio al patrón `código-YYYY`.
 * Conserva códigos que ya incluyen un año de 4 dígitos (`001-2026`, `001-2025`,
 * `R.R. N° 0124-2026-UNCP`) y completa con `-{añoActual}` (America/Lima) si
 * se omite el año (`001` -> `001-2026`).
 */
export function normalizeAgreementCode(raw: string, year?: number): string {
  const clean = (raw ?? "").trim().toUpperCase().replace(/-+$/, "").trim();
  if (!clean) return "";
  if (
    /(?:[-/\s](?:19|20)\d{2}(?:$|[-/\s]))|(?:^(?:19|20)\d{2}[-/\s])/.test(
      clean,
    )
  ) {
    return clean;
  }
  return `${clean}-${year ?? currentLimaYear()}`;
}
