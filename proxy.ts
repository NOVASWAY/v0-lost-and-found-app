import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import crypto from "crypto"
import { verifyAccessToken } from "@/lib/jwt"
import { prisma, withDbRetry } from "@/lib/db"

const MEMBER_PATHS = [
  "/dashboard",
  "/browse",
  "/upload",
  "/my-claims",
  "/my-uploads",
  "/profile",
  "/orders",
  "/missions",
  "/items",
] as const

function matchesPrefix(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => pathname === p || pathname.startsWith(`${p}/`))
}

export async function proxy(request: NextRequest) {
  const isDev = process.env.NODE_ENV !== "production"
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64")

  // Use the nonce for scripts; keep unsafe-inline only in development where Next
  // HMR still needs eval. Production relies on the nonce forwarded via x-nonce.
  const scriptSrc = isDev
    ? `script-src 'self' 'unsafe-inline' 'unsafe-eval' 'nonce-${nonce}'`
    : `script-src 'self' 'nonce-${nonce}'`
  const upgradeInsecure = isDev ? "" : "upgrade-insecure-requests;"
  const cspHeader = `default-src 'self'; ${scriptSrc}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; ${upgradeInsecure}`

  // Forward the nonce + CSP via request headers so Next.js can inject the nonce
  // into inline scripts during server rendering. Also set on the response so the
  // browser enforces the policy.
  const requestHeaders = new Headers(request.headers)
  requestHeaders.set("x-nonce", nonce)
  requestHeaders.set("Content-Security-Policy", cspHeader)

  const response = NextResponse.next({ request: { headers: requestHeaders } })

  // Security Headers
  response.headers.set("X-DNS-Prefetch-Control", "off")
  response.headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload")
  response.headers.set("X-Frame-Options", "DENY")
  response.headers.set("X-Content-Type-Options", "nosniff")
  response.headers.set("Referrer-Policy", "no-referrer")
  response.headers.set("X-Permitted-Cross-Domain-Policies", "none")
  response.headers.set("Content-Security-Policy", cspHeader)

  // Permissions Policy - Deny dangerous features
  response.headers.set(
    "Permissions-Policy",
    "geolocation=(), microphone=(), camera=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()"
  )

  // Additional security headers
  response.headers.set("Cross-Origin-Opener-Policy", "same-origin")
  response.headers.set("Cross-Origin-Resource-Policy", "same-origin")

  // ---- Server-side route protection ----
  // Enforce authentication/authorization before the page renders so access is
  // not left to client-side useEffect redirects alone.
  const { pathname } = request.nextUrl

  const isAdminPath = pathname === "/admin" || pathname.startsWith("/admin/")
  const isVolunteerPath = pathname === "/volunteer" || pathname.startsWith("/volunteer/")
  const isPlaybooksPath = pathname === "/playbooks" || pathname.startsWith("/playbooks/")
  const isMemberPath = matchesPrefix(pathname, MEMBER_PATHS)

  if (isAdminPath || isVolunteerPath || isPlaybooksPath || isMemberPath) {
    const token = request.cookies.get("auth_token")?.value
    const payload = token ? verifyAccessToken(token) : null

    // Re-validate against the database: reject stale/revoked sessions (tokenVersion
    // bumped on password change) and reflect the user's CURRENT role, so a demoted
    // or deleted account loses privileged page access immediately rather than for
    // the remainder of the (up to 8h) token lifetime.
    let currentRole: string | null = null
    let lookupFailed = false
    if (payload && prisma) {
      try {
        const user = await withDbRetry(() =>
          prisma.user.findUnique({
            where: { id: payload.sub },
            select: { role: true, tokenVersion: true },
          })
        )
        if (user && user.tokenVersion === payload.tokenVersion) {
          currentRole = user.role
        }
      } catch {
        // DB unavailable — deny privileged access rather than granting by default.
        lookupFailed = true
      }
    }

    if (lookupFailed) {
      // The cookie may well be valid; we just cannot verify it right now.
      // Redirecting to /login would loop (the client still holds an optimistic
      // session and bounces straight back), so surface a retryable error.
      const outage = new NextResponse("Session verification temporarily unavailable.", {
        status: 503,
        headers: response.headers,
      })
      outage.headers.set("Cache-Control", "no-store")
      outage.headers.set("Retry-After", "5")
      return outage
    }

    const isAdmin = currentRole === "admin"
    const isStaff = currentRole === "admin" || currentRole === "volunteer"
    const isAuthed = currentRole !== null

    if (
      (isAdminPath && !isAdmin) ||
      (isVolunteerPath && !isStaff) ||
      (isPlaybooksPath && !isStaff) ||
      (isMemberPath && !isAuthed)
    ) {
      const url = request.nextUrl.clone()
      url.search = ""

      // A signed-in user who lacks the role must NOT be sent to /login: the
      // login page redirects authenticated users onward, so ?next=/admin would
      // bounce between /login and /admin forever. Send them to their own
      // landing page instead.
      if (isAuthed) {
        url.pathname =
          currentRole === "admin"
            ? "/admin"
            : currentRole === "volunteer"
              ? "/volunteer/dashboard"
              : "/dashboard"
        return NextResponse.redirect(url)
      }

      // Remember where the anonymous user was headed so login can return them
      // there. The login page validates this is a same-origin path (and that
      // the role may access it) before using it.
      url.pathname = "/login"
      const destination = `${pathname}${request.nextUrl.search}`
      if (destination !== "/login") {
        url.searchParams.set("next", destination)
      }
      return NextResponse.redirect(url)
    }
  }

  return response
}

export const config = {
  matcher: [
    "/((?!api|_next/static|_next/image|favicon.ico).*)",
  ],
}
