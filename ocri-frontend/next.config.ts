import type { NextConfig } from "next";

// Todo el API del backend vive bajo el prefijo /api (setGlobalPrefix en el
// backend). El frontend lo proxea por el mismo origen cuando `API_PROXY_URL`
// está definido (producción/Docker) con UNA sola rewrite: así las páginas de la
// UI (/seguimiento, /users, /reports, /institutions, /dependencias, …) nunca
// colisionan con las rutas del API, que antes las secuestraban.

async function apiRewrites() {
  const target = process.env.API_PROXY_URL?.trim().replace(/\/+$/, "");
  if (!target) return [];

  return [
    { source: "/api/:path*", destination: `${target}/api/:path*` },
  ];
}

const nextConfig: NextConfig = {
  // Build autocontenido para producción: genera .next/standalone que solo
  // necesita node para servir toda la app (un solo puerto).
  output: "standalone",

  // Alinea el límite de cuerpo del proxy Next.js 16 (default 10 MB) con
  // MAX_TOTAL_UPLOAD_BYTES (150 MB + margen multipart) y subidas de hasta 50 MB.
  experimental: {
    proxyClientMaxBodySize: "160mb",
    proxyTimeout: 120_000,
  },

  // Caché de 24h para imágenes optimizadas por Next Image (logo y fondo login).
  images: {
    minimumCacheTTL: 86400,
  },

  async headers() {
    const isProd = process.env.NODE_ENV === "production";
    const csp = [
      "default-src 'self'",
      // Next inyecta el runtime y el payload RSC en <script> inline sin nonce;
      // 'unsafe-inline' es la contrapartida de no usar nonces (proxy). El resto
      // de la política bloquea orígenes externos, frames y objectos embebidos.
      `script-src 'self' 'unsafe-inline'${isProd ? "" : " 'unsafe-eval'"}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      // En producción todas las peticiones pasan por el proxy BFF en el mismo origen.
      `connect-src 'self'${isProd ? "" : " http://localhost:3000 http://localhost:3001 https:"}`,
      "worker-src 'self' blob:",
      "child-src 'self' blob:",
      "frame-src 'self' blob:",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'self' blob:",
    ].join("; ");

    return [
      {
        source: "/:path*",
        headers: [
          // Solo se envía por HTTPS en despliegues reales; aquí el valor es
          // seguro incluso en dev (no activa nada si la conexión es HTTP).
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains",
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), browsing-topics=()",
          },
          { key: "Content-Security-Policy", value: csp },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
        ],
      },
      // Caché HTTP de 24h (con revalidación en segundo plano de 7 días) para
      // assets gráficos estáticos públicos (logo y fondo de /login).
      {
        source: "/logo-ocri.png",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      },
      {
        source: "/bg-ocri-login.jpg",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      },
    ];
  },

  async rewrites() {
    // beforeFiles: el proxy del API precede a redirects, rutas de fs y dinámicas,
    // para que /agreements, /process, etc. siempre lleguen al backend y nunca a
    // una página de la UI (evita conflicto con las redirecciones de compat).
    return {
      beforeFiles: await apiRewrites(),
      afterFiles: [],
    };
  },

  async redirects() {
    return [
      // Redirecciones de compatibilidad para URLs antiguas eliminadas.
      // /agreements/* NO está aquí: vive en el API y el rewrite beforeFiles lo
      // proxea al backend (si quedara, la redirección capturaría las llamadas).
      { source: '/convenios-vigentes', destination: '/convenios', permanent: false },
      { source: '/convenios/vigencia', destination: '/convenios', permanent: false },
      // Detalle del expediente completo (Etapa 1+2+3) en /convenios/:id.
      // Las rutas /propuestas/:id, /registro/:id y /seguimiento/:id son detalles
      // enfocados por etapa y se resuelven con páginas propias (ids numéricos).
    ];
  },
};

export default nextConfig;