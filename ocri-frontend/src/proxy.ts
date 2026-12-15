import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
    createHash,
    createHmac,
    randomBytes,
    timingSafeEqual,
} from "node:crypto";
import { roleHome } from "@/lib/auth";

// ── Cookies de sesión ─────────────────────────────────────────────────────
// `access_token` es httpOnly: el navegador la adjunta sola en cada petición
// pero el JavaScript de la página NO puede leerla, de modo que un XSS no
// puede exfiltrarla. Quien la escribe y la vacía es este proxy; el navegador
// solo la transporta. `user` queda legible porque la UI la lee para mostrar
// el nombre en el layout, pero la autorización SIEMPRE sale del JWT
// verificado, nunca de esa cookie.
const SESSION_COOKIE = "access_token";
const USER_COOKIE = "user";
const OAUTH_STATE_COOKIE = "ocri_oauth_state";
const OAUTH_STATE_TTL_SECONDS = 10 * 60;

const KNOWN_SSO_ERRORS = new Set([
    "sso_disabled",
    "sso_invalid",
    "sso_domain",
    "sso_group",
    "sso_not_authorized",
    "sso_inactive",
    "sso_account_mismatch",
    "sso_unavailable",
    "sso_cancelled",
    "sso_state_invalid",
    "sso_provider_error",
]);

// Duración de la cookie = duración del JWT (JWT_EXPIRES_IN: '8h' en
// ocri-backend/src/auth/auth.module.ts). Si cambia uno, debe cambiar el otro.
const SESSION_TTL_SECONDS = 8 * 60 * 60;

// Body máximo aceptado en el login: solo van email + contraseña (~200B). Un
// límite estricto evita que el proxy bufferice cuerpos gigantes en memoria
// antes de reenviarlos al backend (DoS sobre el nodo del frontend).
const LOGIN_MAX_BODY_BYTES = 16 * 1024;

/** URL interna del backend (la misma variable que usa la rewrite de next.config.ts). */
function backendUrl(): string | null {
    return process.env.API_PROXY_URL?.trim().replace(/\/+$/, "") || null;
}

/**
 * Propaga cabeceras de contexto del cliente original (IP y User-Agent) hacia el
 * backend para que el rate-limiter de login y la bitácora de auditoría
 * (`audit_logs`) registren al cliente real y no la IP del contenedor Next.js.
 */
function buildForwardedHeaders(
    request: NextRequest,
    extra: Record<string, string> = {},
): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (process.env.TRUST_PROXY === "true") {
        const xff = request.headers.get("x-forwarded-for");
        const realIp = request.headers.get("x-real-ip");
        if (xff) {
            headers["x-forwarded-for"] = xff;
        } else if (realIp) {
            headers["x-forwarded-for"] = realIp;
        }
    }
    const ua = request.headers.get("user-agent");
    if (ua) {
        headers["user-agent"] = ua;
    }
    return headers;
}

// Áreas protegidas: todas las páginas autenticadas del ciclo de vida del convenio
const protectedPrefixes = [
    "/dashboard",
    "/propuestas",
    "/registro",
    "/convenios",
    "/seguimiento",
    "/institutions",
    "/dependencias",
    "/reports",
];

/** Claims que nos interesan del JWT emitido por el backend. */
interface JwtClaims {
    sub?: number | string;
    email?: string;
    role?: string;
    iss?: string;
    aud?: string;
    exp?: number;
    nbf?: number;
}

const base64UrlToBuffer = (part: string): Buffer =>
    Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64");

let missingSecretWarned = false;

/**
 * Verifica firma HS256 y expiración del access_token. Devuelve null si el
 * token no es utilizable.
 *
 * El rol se toma SIEMPRE de aquí y nunca de la cookie `user`: esa cookie la
 * escribe el cliente y cualquier visitante puede forjarla para que el proxy
 * le deje pasar. La API sigue exigiendo el JWT igualmente, pero la UI tampoco
 * debe rendirse ante una cookie manipulada.
 */
function verifyJwt(token: string): JwtClaims | null {
    const secret = process.env.JWT_SECRET;
    if (!secret) {
        if (!missingSecretWarned) {
            missingSecretWarned = true;
            console.error(
                "[proxy] JWT_SECRET no está definido: se deniega toda sesión (fail closed).",
            );
        }
        return null;
    }

    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [header, payload, signature] = parts;

    let headerJson: { alg?: string };
    try {
        headerJson = JSON.parse(base64UrlToBuffer(header).toString("utf8"));
    } catch {
        return null;
    }
    // El backend emite HS256. Rechazar cualquier otro algoritmo (p. ej.
    // "none" o uno asimétrico) evita el ataque de cambio de algoritmo.
    if (headerJson.alg !== "HS256") return null;

    let provided: Buffer;
    try {
        provided = base64UrlToBuffer(signature);
    } catch {
        return null;
    }
    const expected = createHmac("sha256", secret)
        .update(`${header}.${payload}`)
        .digest();
    if (expected.length !== provided.length) return null;
    if (!timingSafeEqual(expected, provided)) return null;

    let claims: JwtClaims;
    try {
        claims = JSON.parse(base64UrlToBuffer(payload).toString("utf8"));
    } catch {
        return null;
    }

    if (typeof claims.exp !== "number" || claims.exp * 1000 <= Date.now()) {
        return null;
    }
    if (claims.iss !== "ocri-api" || claims.aud !== "ocri-web") {
        return null;
    }
    // `nbf` (not-before) futuro: el token aún no es válido.
    if (typeof claims.nbf === "number" && claims.nbf * 1000 > Date.now()) {
        return null;
    }
    // El `sub` debe ser un id de usuario numérico positivo (el backend lo firma
    // como Number(user.id)); sin él la sesión no puede resolverse.
    const sub = claims.sub;
    if (
        typeof sub !== "number" ||
        !Number.isInteger(sub) ||
        sub <= 0
    ) {
        return null;
    }
    if (!claims.role) return null;
    return claims;
}

// Cuenta única institucional de OCRI (sin roles): cualquier sesión válida accede a todo.
function roleAllowed(role: string | undefined): boolean {
    return Boolean(role);
}

function isSecureRequest(request: NextRequest): boolean {
    if (process.env.COOKIE_SECURE === "true") return true;
    if (request.nextUrl.protocol === "https:") return true;
    if (process.env.TRUST_PROXY === "true") {
        const proto = request.headers
            .get("x-forwarded-proto")
            ?.split(",")[0]
            ?.trim();
        return proto?.toLowerCase() === "https";
    }
    return false;
}

/**
 * Construye una URL absoluta hacia la propia aplicación respetando el dominio
 * público configurado (`APP_PUBLIC_URL`) o los headers del reverse proxy de OTI.
 */
function buildPublicUrl(request: NextRequest, pathAndQuery: string): URL {
    const envUrl = process.env.APP_PUBLIC_URL?.trim().replace(/\/+$/, "");
    if (envUrl) {
        return new URL(pathAndQuery, `${envUrl}/`);
    }
    if (process.env.TRUST_PROXY === "true") {
        const host = request.headers
            .get("x-forwarded-host")
            ?.split(",")[0]
            ?.trim();
        const proto =
            request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ||
            (isSecureRequest(request) ? "https" : "http");
        if (host) {
            return new URL(pathAndQuery, `${proto}://${host}/`);
        }
    }
    return new URL(pathAndQuery, request.url);
}

interface OAuthStatePayload {
    state: string;
    nonce: string;
    code_verifier: string;
    exp: number;
}

function signOAuthState(payload: OAuthStatePayload): string | null {
    const secret = process.env.JWT_SECRET;
    if (!secret) return null;
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
        "base64url",
    );
    const sig = createHmac("sha256", secret)
        .update(`oauth:${encoded}`)
        .digest("base64url");
    return `${encoded}.${sig}`;
}

function verifyOAuthState(raw: string | undefined): OAuthStatePayload | null {
    const secret = process.env.JWT_SECRET;
    if (!secret || !raw) return null;
    const dot = raw.indexOf(".");
    if (dot <= 0) return null;
    const encoded = raw.slice(0, dot);
    const providedStr = raw.slice(dot + 1);
    const expected = createHmac("sha256", secret)
        .update(`oauth:${encoded}`)
        .digest();
    let provided: Buffer;
    try {
        provided = base64UrlToBuffer(providedStr);
    } catch {
        return null;
    }
    if (expected.length !== provided.length) return null;
    if (!timingSafeEqual(expected, provided)) return null;

    let parsed: OAuthStatePayload;
    try {
        parsed = JSON.parse(
            base64UrlToBuffer(encoded).toString("utf8"),
        ) as OAuthStatePayload;
    } catch {
        return null;
    }
    if (
        !parsed.state ||
        !parsed.nonce ||
        !parsed.code_verifier ||
        typeof parsed.exp !== "number" ||
        parsed.exp <= Date.now()
    ) {
        return null;
    }
    return parsed;
}

function clearOAuthStateCookie(
    response: NextResponse,
    request: NextRequest,
): NextResponse {
    response.cookies.set(OAUTH_STATE_COOKIE, "", {
        httpOnly: true,
        sameSite: "lax",
        secure: isSecureRequest(request),
        path: "/api/auth/microsoft",
        maxAge: 0,
    });
    return response;
}

function setSessionCookies(
    response: NextResponse,
    request: NextRequest,
    accessToken: string,
    user: unknown,
): NextResponse {
    const secure = isSecureRequest(request);
    response.cookies.set(SESSION_COOKIE, accessToken, {
        httpOnly: true,
        sameSite: "lax",
        secure,
        path: "/",
        maxAge: SESSION_TTL_SECONDS,
    });
    // `ResponseCookies.set()` ya URL-encoda el valor; `parseUserCookie`
    // (lib/auth.ts) decodifica una vez. Pasamos el JSON crudo, igual que hacía
    // js-cookie antes del refactor httpOnly.
    response.cookies.set(USER_COOKIE, JSON.stringify(user), {
        // Legible por la UI (muestra el nombre); sin peso en autorización.
        sameSite: "lax",
        secure,
        path: "/",
        maxAge: SESSION_TTL_SECONDS,
    });
    return response;
}

function withNoStore(response: NextResponse): NextResponse {
    response.headers.set("Cache-Control", "no-store, private");
    response.headers.set("Pragma", "no-cache");
    return response;
}

/** Firma el header interno BFF -> Backend para endpoints reservados de SSO. */
function signBffInternalHeader(action: string): string | null {
    const secret = process.env.JWT_SECRET;
    if (!secret) return null;
    const ts = String(Date.now());
    const sig = createHmac("sha256", secret)
        .update(`bff:${action}:${ts}`)
        .digest("base64url");
    return `${ts}.${sig}`;
}

function isAllowedMicrosoftAuthorizeUrl(rawUrl: string): boolean {
    try {
        const parsed = new URL(rawUrl);
        return (
            parsed.protocol === "https:" &&
            parsed.origin === "https://login.microsoftonline.com"
        );
    } catch {
        return false;
    }
}

function redirectLoginWithError(
    request: NextRequest,
    rawCode: string,
): NextResponse {
    const safeCode = KNOWN_SSO_ERRORS.has(rawCode) ? rawCode : "sso_invalid";
    const response = NextResponse.redirect(
        buildPublicUrl(request, `/login?error=${safeCode}`),
    );
    return withNoStore(clearOAuthStateCookie(response, request));
}

/**
 * GET /api/auth/microsoft/login: inicia el flujo OIDC con PKCE S256 y redirige
 * al navegador a Microsoft Entra ID (correo institucional UNCP).
 */
async function handleMicrosoftLogin(
    request: NextRequest,
): Promise<NextResponse> {
    const backend = backendUrl();
    if (!backend) {
        return redirectLoginWithError(request, "sso_unavailable");
    }

    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const codeVerifier = randomBytes(48).toString("base64url");
    const codeChallenge = createHash("sha256")
        .update(codeVerifier)
        .digest("base64url");

    const signedCookie = signOAuthState({
        state,
        nonce,
        code_verifier: codeVerifier,
        exp: Date.now() + OAUTH_STATE_TTL_SECONDS * 1000,
    });
    if (!signedCookie) {
        return redirectLoginWithError(request, "sso_unavailable");
    }

    const internalAuth = signBffInternalHeader("microsoft/authorize");
    if (!internalAuth) {
        return redirectLoginWithError(request, "sso_unavailable");
    }

    let upstream: Response;
    try {
        upstream = await fetch(`${backend}/api/auth/microsoft/authorize`, {
            method: "POST",
            headers: buildForwardedHeaders(request, {
                "content-type": "application/json",
                "x-internal-auth": internalAuth,
            }),
            body: JSON.stringify({
                state,
                nonce,
                code_challenge: codeChallenge,
            }),
            signal: AbortSignal.timeout(10_000),
        });
    } catch {
        return redirectLoginWithError(request, "sso_unavailable");
    }

    if (!upstream.ok) {
        const errBody = (await upstream.json().catch(() => ({}))) as {
            error?: string;
        };
        return redirectLoginWithError(
            request,
            errBody.error || "sso_unavailable",
        );
    }

    const payload = (await upstream.json().catch(() => ({}))) as {
        url?: string;
    };
    if (!payload.url || !isAllowedMicrosoftAuthorizeUrl(payload.url)) {
        return redirectLoginWithError(request, "sso_unavailable");
    }

    const response = withNoStore(NextResponse.redirect(payload.url));
    response.cookies.set(OAUTH_STATE_COOKIE, signedCookie, {
        httpOnly: true,
        sameSite: "lax",
        secure: isSecureRequest(request),
        path: "/api/auth/microsoft",
        maxAge: OAUTH_STATE_TTL_SECONDS,
    });
    return response;
}

/**
 * GET /api/auth/microsoft/callback: recibe el código devuelto por Microsoft,
 * verifica `state` contra la cookie firmada, canjea el código en el backend y
 * emite las cookies de sesión httpOnly.
 */
async function handleMicrosoftCallback(
    request: NextRequest,
): Promise<NextResponse> {
    const providerError = request.nextUrl.searchParams.get("error");
    if (providerError) {
        return redirectLoginWithError(
            request,
            providerError === "access_denied"
                ? "sso_cancelled"
                : "sso_provider_error",
        );
    }

    const code = request.nextUrl.searchParams.get("code");
    const state = request.nextUrl.searchParams.get("state");
    const saved = verifyOAuthState(
        request.cookies.get(OAUTH_STATE_COOKIE)?.value,
    );

    if (!code || !state || !saved) {
        return redirectLoginWithError(request, "sso_state_invalid");
    }

    const expectedStateBuf = Buffer.from(saved.state, "utf8");
    const providedStateBuf = Buffer.from(state, "utf8");
    if (
        expectedStateBuf.length !== providedStateBuf.length ||
        !timingSafeEqual(expectedStateBuf, providedStateBuf)
    ) {
        return redirectLoginWithError(request, "sso_state_invalid");
    }

    const backend = backendUrl();
    if (!backend) {
        return redirectLoginWithError(request, "sso_unavailable");
    }

    const internalAuth = signBffInternalHeader("microsoft/exchange");
    if (!internalAuth) {
        return redirectLoginWithError(request, "sso_unavailable");
    }

    let upstream: Response;
    try {
        upstream = await fetch(`${backend}/api/auth/microsoft/exchange`, {
            method: "POST",
            headers: buildForwardedHeaders(request, {
                "content-type": "application/json",
                "x-internal-auth": internalAuth,
            }),
            body: JSON.stringify({
                code,
                code_verifier: saved.code_verifier,
                nonce: saved.nonce,
            }),
            signal: AbortSignal.timeout(15_000),
        });
    } catch {
        return redirectLoginWithError(request, "sso_unavailable");
    }

    if (!upstream.ok) {
        const errBody = (await upstream.json().catch(() => ({}))) as {
            error?: string;
        };
        return redirectLoginWithError(request, errBody.error || "sso_invalid");
    }

    const payload = (await upstream.json().catch(() => ({}))) as {
        access_token?: string;
        user?: { role?: string };
    };
    if (!payload.access_token || !payload.user) {
        return redirectLoginWithError(request, "sso_invalid");
    }

    const home = roleHome(payload.user.role);
    const response = withNoStore(
        NextResponse.redirect(buildPublicUrl(request, home)),
    );
    clearOAuthStateCookie(response, request);
    return setSessionCookies(
        response,
        request,
        payload.access_token,
        payload.user,
    );
}

/** Vacia las cookies de sesión en la respuesta (token inválido o caducado). */
function clearSession(
    response: NextResponse,
    request?: NextRequest,
): NextResponse {
    const secure = request ? isSecureRequest(request) : false;
    response.cookies.set(SESSION_COOKIE, "", {
        httpOnly: true,
        path: "/",
        maxAge: 0,
        sameSite: "lax",
        secure,
    });
    response.cookies.set(USER_COOKIE, "", {
        path: "/",
        maxAge: 0,
        sameSite: "lax",
        secure,
    });
    return response;
}

function normalizeHostHeader(value: string | null | undefined): string | null {
    if (!value) return null;
    return value.trim().toLowerCase().replace(/:(80|443)$/, "");
}

function sameOriginOrNoOrigin(request: NextRequest): boolean {
    const fetchSite = request.headers.get("sec-fetch-site");
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
        return false;
    }

    const reqHost = normalizeHostHeader(
        process.env.TRUST_PROXY === "true"
            ? (request.headers.get("x-forwarded-host")?.split(",")[0] ??
                  request.headers.get("host"))
            : request.headers.get("host"),
    );

    const expectedProtocol = isSecureRequest(request) ? "https:" : "http:";

    const origin = request.headers.get("origin");
    if (origin) {
        try {
            const parsed = new URL(origin);
            return (
                parsed.protocol === expectedProtocol &&
                normalizeHostHeader(parsed.host) !== null &&
                normalizeHostHeader(parsed.host) === reqHost
            );
        } catch {
            return false;
        }
    }

    const referer = request.headers.get("referer");
    if (referer) {
        try {
            const parsed = new URL(referer);
            return (
                parsed.protocol === expectedProtocol &&
                normalizeHostHeader(parsed.host) !== null &&
                normalizeHostHeader(parsed.host) === reqHost
            );
        } catch {
            return false;
        }
    }

    return fetchSite === "same-origin";
}

async function readBoundedText(
    request: NextRequest,
    maxBytes: number,
): Promise<{ text: string } | { tooLarge: true }> {
    if (!request.body) return { text: "" };
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
                total += value.byteLength;
                if (total > maxBytes) {
                    await reader.cancel();
                    return { tooLarge: true };
                }
                chunks.push(value);
            }
        }
    } finally {
        reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return { text: new TextDecoder().decode(merged) };
}

/**
 * POST /api/auth/login: autentica contra el backend y entrega la sesión como
 * cookie httpOnly. El token NUNCA viaja en el cuerpo de la respuesta, de modo
 * que el JavaScript de la página no puede leerlo ni guardarlo.
 */
async function handleLogin(request: NextRequest): Promise<NextResponse> {
    // Anti login-CSRF: un formulario en un sitio de terceros no supera esta
    // comprobación de origen.
    if (!sameOriginOrNoOrigin(request)) {
        return NextResponse.json(
            { message: "Origen de la petición no permitido." },
            { status: 403 },
        );
    }

    // Límite de tamaño: solo se espera email + contraseña. Rechazar antes de
    // leer evita bufferizar cuerpos arbitrariamente grandes en el proxy.
    const contentLength = Number(request.headers.get("content-length") || 0);
    if (contentLength > LOGIN_MAX_BODY_BYTES) {
        return NextResponse.json(
            { message: "Cuerpo de la petición demasiado grande." },
            { status: 413 },
        );
    }

    const backend = backendUrl();
    if (!backend) {
        return NextResponse.json(
            {
                message:
                    "API_PROXY_URL no está definido: el frontend no puede autenticar contra el backend.",
            },
            { status: 500 },
        );
    }

    const bodyRead = await readBoundedText(request, LOGIN_MAX_BODY_BYTES);
    if ("tooLarge" in bodyRead) {
        return NextResponse.json(
            { message: "Cuerpo de la petición demasiado grande." },
            { status: 413 },
        );
    }

    let upstream: Response;
    try {
        upstream = await fetch(`${backend}/api/auth/login`, {
            method: "POST",
            headers: buildForwardedHeaders(request, {
                "content-type": "application/json",
            }),
            body: bodyRead.text,
        });
    } catch {
        return NextResponse.json(
            { message: "No se pudo conectar con el backend de autenticación." },
            { status: 502 },
        );
    }

    // Credenciales inválidas (401) u otro error del backend: se reenvía tal cual.
    if (!upstream.ok) {
        return new NextResponse(await upstream.text(), {
            status: upstream.status,
            headers: { "content-type": "application/json" },
        });
    }

    let payload: { access_token?: string; user?: unknown };
    try {
        payload = (await upstream.json()) as typeof payload;
    } catch {
        return NextResponse.json(
            { message: "El backend devolvió una respuesta inesperada." },
            { status: 502 },
        );
    }

    if (!payload.access_token || !payload.user) {
        return NextResponse.json(
            { message: "El backend no devolvió un token de sesión válido." },
            { status: 502 },
        );
    }

    const response = withNoStore(NextResponse.json({ user: payload.user }));
    return setSessionCookies(
        response,
        request,
        payload.access_token,
        payload.user,
    );
}

/**
 * POST /api/auth/logout: única forma de vaciar la cookie httpOnly. Con la
 * misma comprobación de origen que el login para evitar que un sitio de
 * terceros cierre la sesión de la víctima (logout CSRF).
 *
 * Además revoca el JWT en el backend (incrementa `token_version` vía
 * POST /api/auth/logout), de modo que el token deja de ser válido aunque
 * alguien lo haya copiado: el logout no es solo "borrar la cookie".
 */
async function handleLogout(request: NextRequest): Promise<NextResponse> {
    if (!sameOriginOrNoOrigin(request)) {
        return NextResponse.json(
            { message: "Origen de la petición no permitido." },
            { status: 403 },
        );
    }

    const backend = backendUrl();
    const token = request.cookies.get(SESSION_COOKIE)?.value;

    if (backend && token) {
        try {
            await fetch(`${backend}/api/auth/logout`, {
                method: "POST",
                headers: buildForwardedHeaders(request, {
                    authorization: `Bearer ${token}`,
                }),
                signal: AbortSignal.timeout(3000),
            });
        } catch {
            // Sin red o backend caído: se limpia la cookie de todos modos; si el
            // token quedó vivo, caducará en máximo 8h (su exp).
        }
    }

    return withNoStore(
        clearSession(NextResponse.json({ ok: true }), request),
    );
}

/**
 * Peticiones al API con sesión en cookie: el proxy inyecta el header
 * `Authorization` (con el JWT verificado) antes de que la rewrite de
 * next.config.ts lo mande al backend, de modo que el JavaScript de la página
 * nunca ve el token.
 *
 * - Cookie inválida o caducada → 401 y cookies limpiadas, para no reenviar la
 *   cookie vieja en cada petición.
 * - Sin cookie (scripts con Bearer propio, endpoints públicos como
 *   /api/health) → pasa tal cual: el backend sigue siendo quien decide.
 */
function proxyApi(
    request: NextRequest,
    token: string | undefined,
): NextResponse {
    if (!token) return NextResponse.next();

    if (!verifyJwt(token)) {
        const response = NextResponse.json(
            { message: "Sesión expirada. Inicie sesión nuevamente." },
            { status: 401 },
        );
        return clearSession(response, request);
    }

    // Un cliente que ya trae su propio Authorization (curl, Postman, scripts)
    // no se toca.
    if (request.headers.get("authorization")) return NextResponse.next();

    const isSafeMethod = ["GET", "HEAD", "OPTIONS"].includes(request.method);
    if (!isSafeMethod) {
        if (!sameOriginOrNoOrigin(request)) {
            return NextResponse.json(
                { message: "Origen de la petición no permitido." },
                { status: 403 },
            );
        }
    }

    const headers = new Headers(request.headers);
    headers.set("authorization", `Bearer ${token}`);
    return NextResponse.next({ request: { headers } });
}

export function proxy(request: NextRequest) {
    const token = request.cookies.get(SESSION_COOKIE)?.value;
    const { pathname } = request.nextUrl;

    // ── Rutas del API ────────────────────────────────────────────────────
    // /api/* pasa por aquí ANTES de la rewrite beforeFiles que lo proxea al
    // backend, así que este es el punto donde se gestiona la sesión del API
    // (login/logout) y se inyecta el Authorization verificado.
    if (pathname.startsWith("/api/")) {
        if (pathname === "/api/auth/login" && request.method === "POST") {
            return handleLogin(request);
        }
        if (pathname === "/api/auth/microsoft/login" && request.method === "GET") {
            return handleMicrosoftLogin(request);
        }
        if (pathname === "/api/auth/microsoft/callback" && request.method === "GET") {
            return handleMicrosoftCallback(request);
        }
        // Endpoints internos de Microsoft: solo los invoca este proxy por red interna.
        if (
            pathname === "/api/auth/microsoft/authorize" ||
            pathname === "/api/auth/microsoft/exchange"
        ) {
            return NextResponse.json(
                { message: "No encontrado." },
                { status: 404 },
            );
        }
        if (pathname === "/api/auth/logout") {
            if (request.method !== "POST") {
                return NextResponse.json(
                    { message: "Método no permitido." },
                    { status: 405 },
                );
            }
            return handleLogout(request);
        }
        return proxyApi(request, token);
    }

    // Solo hay sesión si la firma y la expiración aguantan; una cookie con un
    // token basura (o forjado) cuenta como no tener sesión.
    const claims = token ? verifyJwt(token) : null;

    const isProtected = protectedPrefixes.some(
        (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    );

    // La gestión de usuarios/roles fue retirada: redirigir /users al inicio.
    if (pathname === "/users" || pathname.startsWith("/users/")) {
        return NextResponse.redirect(
            buildPublicUrl(request, claims ? "/dashboard" : "/login"),
        );
    }

    // Sin sesión válida en ruta protegida: a login (y se limpian cookies
    // inválidas para que no vuelvan a mandarse en cada petición).
    if (isProtected && !claims) {
        const response = NextResponse.redirect(buildPublicUrl(request, "/login"));
        return token ? clearSession(response, request) : response;
    }

    const home = roleHome(claims?.role);

    // Raíz con sesión: a la pantalla de inicio
    if (pathname === "/" && claims) {
        return NextResponse.redirect(buildPublicUrl(request, home));
    }

    // Si ya tiene sesión activa y quiere entrar al login, redirigir a su inicio
    if (pathname === "/login" && claims) {
        return NextResponse.redirect(buildPublicUrl(request, home));
    }

    // Restricción de sesión: si la página no le corresponde, va a su inicio
    if (isProtected && claims && !roleAllowed(claims.role) && pathname !== home) {
        return NextResponse.redirect(buildPublicUrl(request, home));
    }

    return NextResponse.next();
}

export const config = {
    matcher: [
        "/",
        "/api/:path*",
        "/dashboard/:path*",
        "/propuestas/:path*",
        "/registro/:path*",
        "/convenios/:path*",
        "/seguimiento/:path*",
        "/institutions/:path*",
        "/dependencias/:path*",
        "/reports/:path*",
        "/users/:path*",
        "/login",
    ],
};
