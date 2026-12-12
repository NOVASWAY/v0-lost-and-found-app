import withPWA, { runtimeCaching } from "@ducanh2912/next-pwa";

/** @type {import('next').NextConfig} */
const securityHeaders = [
  { key: "X-DNS-Prefetch-Control", value: "off" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Permissions-Policy", value: "geolocation=(), microphone=(), camera=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
  { key: "X-Permitted-Cross-Domain-Policies", value: "none" },
]

const nextConfig = {
  // Do not advertise the framework in responses.
  poweredByHeader: false,
  typescript: {
    // Production should fail fast on type errors.
    ignoreBuildErrors: false,
  },
  // The Prisma driver adapters must be loaded by Node at runtime, not bundled:
  // the SQLite adapter requires the native better-sqlite3 binding, which breaks
  // when webpack inlines it (dev server returns 500 on every DB query).
  serverExternalPackages: ["@prisma/adapter-better-sqlite3", "@prisma/adapter-pg", "better-sqlite3"],
  images: {
    unoptimized: true,
  },
  // next-pwa adds a webpack hook; keep Turbopack explicit for Next 16 previews.
  turbopack: {},
  async headers() {
    return [
      // Apply the same hardening to API routes (middleware excludes /api).
      {
        source: "/api/:path*",
        headers: securityHeaders,
      },
    ]
  },
}

// This app is fully dynamic and authenticated: HTML/RSC responses carry a
// per-request CSP nonce and per-user data, so the service worker must never
// cache navigations or API responses. Serving a cached navigation from a
// previous deployment left long-lived tabs/PWAs referencing purged chunks
// (dead buttons, no hydration). Keep only static-asset runtime caching.
const NO_CACHE_RUNTIME = new Set(["apis", "pages", "pages-rsc", "pages-rsc-prefetch", "start-url"])

const pwaConfig = withPWA({
  dest: "public",
  cacheOnFrontEndNav: false,
  cacheStartUrl: false,
  dynamicStartUrl: false,
  reloadOnOnline: true,
  workboxOptions: {
    runtimeCaching: runtimeCaching.filter((entry) => !NO_CACHE_RUNTIME.has(entry.options?.cacheName)),
  },
  disable: process.env.NODE_ENV === "development",
});

export default pwaConfig(nextConfig);
