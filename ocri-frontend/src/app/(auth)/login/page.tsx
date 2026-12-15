import type { AuthProviders } from '@/types/agreements';
import LoginClient from './login-client';

// Renderizado dinámico en servidor: evita cualquier spinner cliente de
// "Verificando método de acceso..." y refleja al instante AUTH_MODE del entorno.
export const dynamic = 'force-dynamic';

const SSO_ERROR_MESSAGES: Record<string, string> = {
    sso_not_authorized:
        'Tu correo institucional no está autorizado para ingresar al sistema OCRI.',
    sso_inactive:
        'Tu cuenta de OCRI está desactivada. Contacta al administrador.',
    sso_domain:
        'Solo se permite el ingreso con el correo institucional autorizado.',
    sso_group: 'Tu cuenta no pertenece al grupo autorizado de OCRI.',
    sso_account_mismatch:
        'Esta cuenta de OCRI está vinculada a otra identidad de Microsoft. Contacta al administrador.',
    sso_cancelled: 'Se canceló el inicio de sesión con Microsoft.',
    sso_state_invalid:
        'La sesión de verificación expiró. Intenta ingresar nuevamente.',
    sso_disabled:
        'El inicio de sesión con Microsoft no está habilitado en este entorno.',
    sso_provider_error:
        'Microsoft devolvió un error al autenticar. Intenta nuevamente.',
    sso_unavailable:
        'No se pudo conectar con Microsoft en este momento. Intenta nuevamente.',
    sso_invalid:
        'No se pudo validar el inicio de sesión con Microsoft. Intenta nuevamente.',
};

async function fetchAuthProviders(): Promise<AuthProviders> {
    const backend = process.env.API_PROXY_URL?.trim().replace(/\/+$/, '');
    if (!backend) {
        return { local: true, microsoft: false };
    }
    try {
        const res = await fetch(`${backend}/api/auth/providers`, {
            cache: 'no-store',
            signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return { local: true, microsoft: false };
        const data = (await res.json()) as Partial<AuthProviders>;
        return {
            local: Boolean(data.local),
            microsoft: Boolean(data.microsoft),
        };
    } catch {
        return { local: true, microsoft: false };
    }
}

export default async function LoginPage({
    searchParams,
}: {
    searchParams: Promise<{ error?: string | string[] }>;
}) {
    const [providers, params] = await Promise.all([
        fetchAuthProviders(),
        searchParams,
    ]);

    const rawError = Array.isArray(params.error)
        ? params.error[0]
        : params.error;
    const initialError = rawError
        ? (SSO_ERROR_MESSAGES[rawError] ??
          'No se pudo completar el inicio de sesión con Microsoft.')
        : null;

    return <LoginClient providers={providers} initialError={initialError} />;
}
