export interface CurrentUser {
    id: number;
    name: string;
    email: string;
    role: string;
}

/**
 * Lee y parsea la cookie `user` (valor JSON que el proxy guarda URL-encoded).
 * Pensada para usarse en server components (p. ej. el layout), que sí ven las
 * cookies de la petición HTTP. Nunca debe usarse para leer cookies durante el
 * render de un componente cliente: en SSR no existe `document` y el HTML
 * diferiría del cliente (hydration mismatch).
 */
export function parseUserCookie(raw: string | null | undefined): CurrentUser | null {
    if (!raw) return null;

    let decoded = raw;
    try {
        decoded = decodeURIComponent(raw);
    } catch {
        // El valor no estaba URL-encoded; se usa tal cual.
    }

    try {
        return JSON.parse(decoded) as CurrentUser;
    } catch {
        return null;
    }
}

/**
 * OCRI opera con una única cuenta institucional compartida sin distinción de
 * roles: cualquier sesión autenticada tiene acceso completo al flujo.
 */
export function canManage(user: CurrentUser | null | undefined): boolean {
    return Boolean(user);
}

export function canCreate(user: CurrentUser | null | undefined): boolean {
    return Boolean(user);
}

export function isAdmin(user: CurrentUser | null | undefined): boolean {
    return Boolean(user);
}

export function roleHome(_role?: string): string {
    void _role;
    return '/dashboard';
}
