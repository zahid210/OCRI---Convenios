'use client';

import { useEffect, useState, type SyntheticEvent } from 'react';
import { useRouter } from 'next/navigation';
import { fetchApi } from '@/lib/api';
import { roleHome } from '@/lib/auth';
import type { AuthProviders } from '@/types/agreements';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Lock, Mail, ArrowRight, Loader2, ShieldAlert } from 'lucide-react';

// El access_token NO viaja en esta respuesta: lo emite el proxy como cookie
// httpOnly (src/proxy.ts), fuera del alcance del JavaScript de la página.
interface LoginResponse {
    user: {
        id: number;
        name: string;
        email: string;
        role: string;
    };
}

const SSO_ERROR_MESSAGES: Record<string, string> = {
    sso_not_authorized:
        'Tu correo institucional no está autorizado para ingresar al sistema OCRI. Solicita el alta al administrador de OCRI.',
    sso_inactive:
        'Tu cuenta de OCRI está desactivada. Contacta al administrador.',
    sso_domain:
        'Solo se permite el ingreso con el correo institucional de la UNCP (@uncp.edu.pe).',
    sso_group:
        'Tu cuenta no pertenece al grupo autorizado de OCRI.',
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

function MicrosoftMark() {
    return (
        <svg
            width="16"
            height="16"
            viewBox="0 0 21 21"
            fill="none"
            aria-hidden="true"
            className="shrink-0"
        >
            <rect x="1" y="1" width="9" height="9" fill="#F25022" />
            <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
            <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
            <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
        </svg>
    );
}

export default function LoginPage() {
    const router = useRouter();
    const [providers, setProviders] = useState<AuthProviders | null>(null);
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [redirectingMicrosoft, setRedirectingMicrosoft] = useState(false);

    useEffect(() => {
        const params = new URLSearchParams(window.location.search);
        const ssoErr = params.get('error');
        if (ssoErr) {
            // Limpia el query param de la barra sin recargar la página.
            window.history.replaceState(null, '', '/login');
        }
        const initialError = ssoErr
            ? (SSO_ERROR_MESSAGES[ssoErr] ??
              'No se pudo completar el inicio de sesión con Microsoft.')
            : null;

        let cancelled = false;
        fetch('/api/auth/providers', { cache: 'no-store' })
            .then(async (res) => {
                if (!res.ok) throw new Error('providers_unavailable');
                return (await res.json()) as AuthProviders;
            })
            .then((data) => {
                if (cancelled) return;
                if (initialError) setError(initialError);
                setProviders({
                    local: Boolean(data.local),
                    microsoft: Boolean(data.microsoft),
                });
            })
            .catch(() => {
                if (cancelled) return;
                if (initialError) setError(initialError);
                setProviders({ local: true, microsoft: false });
            });

        return () => {
            cancelled = true;
        };
    }, []);

    const handleSubmit = async (e: SyntheticEvent) => {
        e.preventDefault();
        if (loading) return;
        setError(null);
        setLoading(true);

        try {
            const data = await fetchApi<LoginResponse>('/auth/login', {
                method: 'POST',
                body: JSON.stringify({ email, password }),
            });

            if (!data.user) {
                setError('El servidor no devolvió los datos de usuario.');
                return;
            }

            // La cookie httpOnly ya la seteó el proxy en la respuesta del
            // login: aquí solo queda llevar al usuario a su pantalla inicial.
            router.push(roleHome(data.user.role));
            router.refresh();
        } catch (err: unknown) {
            if (err instanceof Error) {
                setError(err.message);
            } else {
                setError('Credenciales inválidas o error de conexión con el servidor.');
            }
        } finally {
            setLoading(false);
        }
    };

    const showMicrosoft = providers?.microsoft ?? false;
    const showLocal = providers?.local ?? false;

    return (
        <main className="relative min-h-dvh w-full flex items-center justify-center bg-primary-hover overflow-hidden font-sans p-4 sm:p-6">
            {/* Animación de resplandor suave opaco circular moviéndose por todo el background */}
            <div className="absolute -top-40 -left-40 w-96 h-96 bg-white/10 rounded-full blur-3xl pointer-events-none animate-[pulse_8s_ease-in-out_infinite]" />
            <div className="absolute -bottom-40 -right-40 w-[30rem] h-[30rem] bg-emerald-400/10 rounded-full blur-3xl pointer-events-none animate-[pulse_10s_ease-in-out_infinite]" />
            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[35rem] h-[35rem] bg-white/[0.07] rounded-full blur-3xl pointer-events-none animate-[ping_12s_cubic-bezier(0,0,0.2,1)_infinite]" />

            {/* Contenedor Central del Login */}
            <div className="relative z-10 w-full max-w-md bg-white p-6 sm:p-10 shadow-2xl border border-gray-100 rounded-none">
                {/* Cabecera / Branding */}
                <div className="space-y-3 text-center mb-8">
                    <div className="mx-auto flex h-12 w-12 items-center justify-center bg-primary-hover text-white font-bold text-base shadow-md">
                        OC
                    </div>
                    <div>
                        <h1 className="text-xl font-bold tracking-tight text-gray-900">
                            OCRI - UNCP
                        </h1>
                        <p className="text-[11px] text-gray-500 uppercase tracking-wider font-medium mt-0.5">
                            Gestión Institucional
                        </p>
                    </div>
                </div>

                {error && (
                    <div
                        role="alert"
                        className="mb-5 p-3 text-xs font-medium text-red-700 bg-red-50 border border-red-200 flex items-start gap-2.5 text-left"
                    >
                        <ShieldAlert className="h-4 w-4 text-red-500 shrink-0 mt-0.5" />
                        <span>{error}</span>
                    </div>
                )}

                {providers === null ? (
                    <div className="py-10 flex items-center justify-center gap-2 text-xs text-gray-500">
                        <Loader2 className="h-4 w-4 animate-spin text-gold" />
                        <span>Verificando método de acceso...</span>
                    </div>
                ) : (
                    <div className="space-y-5">
                        {showMicrosoft && (
                            <div className="space-y-3">
                                <a
                                    href="/api/auth/microsoft/login"
                                    onClick={() => {
                                        setError(null);
                                        setRedirectingMicrosoft(true);
                                    }}
                                    aria-disabled={redirectingMicrosoft}
                                    className={`w-full h-11 rounded-none font-medium bg-primary-hover hover:bg-primary-active text-white border border-primary-hover transition-colors duration-150 flex items-center justify-center gap-3 text-xs cursor-pointer ${
                                        redirectingMicrosoft
                                            ? 'pointer-events-none opacity-80'
                                            : ''
                                    }`}
                                >
                                    {redirectingMicrosoft ? (
                                        <>
                                            <Loader2 className="h-4 w-4 animate-spin" />
                                            <span>Redirigiendo a Microsoft...</span>
                                        </>
                                    ) : (
                                        <>
                                            <span className="bg-white p-1 flex items-center justify-center">
                                                <MicrosoftMark />
                                            </span>
                                            <span>
                                                Iniciar sesión con Microsoft (Correo UNCP)
                                            </span>
                                        </>
                                    )}
                                </a>

                                {!showLocal && (
                                    <p className="text-[11px] text-center text-gray-500 leading-relaxed">
                                        Acceso exclusivo con la cuenta institucional oficial de la
                                        Oficina de Cooperación y Relaciones Internacionales:{' '}
                                        <span className="font-medium text-gray-700 break-all">
                                            cooperacionyrelacionesinternacionales@uncp.edu.pe
                                        </span>
                                        .
                                    </p>
                                )}
                            </div>
                        )}

                        {showMicrosoft && showLocal && (
                            <div className="relative flex items-center py-1">
                                <div className="flex-grow border-t border-gray-200" />
                                <span className="shrink-0 mx-3 text-[11px] uppercase tracking-wider text-gray-400">
                                    o credenciales locales
                                </span>
                                <div className="flex-grow border-t border-gray-200" />
                            </div>
                        )}

                        {showLocal && (
                            <form onSubmit={handleSubmit} className="space-y-4">
                                <div className="space-y-1.5 text-left">
                                    <Label
                                        htmlFor="email"
                                        className="text-xs font-medium text-gray-700"
                                    >
                                        Correo Institucional
                                    </Label>
                                    <div className="relative">
                                        <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-gray-400">
                                            <Mail className="h-4 w-4" />
                                        </div>
                                        <Input
                                            id="email"
                                            type="email"
                                            placeholder="cooperacionyrelacionesinternacionales@uncp.edu.pe"
                                            value={email}
                                            onChange={(e) => setEmail(e.target.value)}
                                            className="pl-9 h-10 rounded-none bg-gray-50 border-gray-200 text-xs text-gray-900 placeholder:text-gray-400 focus:bg-white focus-visible:ring-1 focus-visible:ring-gold focus-visible:border-gold"
                                            required
                                        />
                                    </div>
                                </div>

                                <div className="space-y-1.5 text-left">
                                    <Label
                                        htmlFor="password"
                                        className="text-xs font-medium text-gray-700"
                                    >
                                        Contraseña
                                    </Label>
                                    <div className="relative">
                                        <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-gray-400">
                                            <Lock className="h-4 w-4" />
                                        </div>
                                        <Input
                                            id="password"
                                            type="password"
                                            placeholder="••••••••"
                                            value={password}
                                            onChange={(e) => setPassword(e.target.value)}
                                            className="pl-9 h-10 rounded-none bg-gray-50 border-gray-200 text-xs text-gray-900 placeholder:text-gray-400 focus:bg-white focus-visible:ring-1 focus-visible:ring-gold focus-visible:border-gold"
                                            required
                                        />
                                    </div>
                                </div>

                                <Button
                                    type="submit"
                                    className="w-full h-10 rounded-none font-medium bg-gold hover:bg-gold-dark text-white transition-colors duration-150 flex items-center justify-center gap-2 group mt-2 text-xs"
                                    disabled={loading}
                                >
                                    {loading ? (
                                        <span>Autenticando...</span>
                                    ) : (
                                        <>
                                            <span>Acceder al Sistema</span>
                                            <ArrowRight className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-1" />
                                        </>
                                    )}
                                </Button>
                            </form>
                        )}
                    </div>
                )}

                <div className="mt-8 pt-4 border-t border-gray-100 flex items-center justify-center text-[11px] text-gray-400">
                    <span>Universidad Nacional del Centro del Perú</span>
                </div>
            </div>
        </main>
    );
}
