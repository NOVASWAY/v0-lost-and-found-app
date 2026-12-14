import { NextRequest, NextResponse } from "next/server"
import { prisma } from "@/lib/db"
import { getAuthenticatedUser } from "@/lib/auth-middleware"
import { assertSameOrigin } from "@/lib/security"
import { rateLimit, getClientIdentifier } from "@/lib/rate-limit"
import { AUTH_COOKIE_NAME } from "@/lib/jwt"

export async function POST(request: NextRequest) {
  // Clear the cookie on every outcome that is a legitimate logout attempt,
  // including internal errors: the client has already dropped its UI state, and
  // a surviving httpOnly cookie would silently sign the user back in on reload.
  const clearAuthCookie = (response: NextResponse) => {
    response.cookies.set(AUTH_COOKIE_NAME, "", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 0,
      expires: new Date(0),
    })
    response.headers.set("Cache-Control", "no-store, max-age=0")
    response.headers.set("Pragma", "no-cache")
    return response
  }

  try {
    if (!assertSameOrigin(request)) {
      return NextResponse.json({ error: "CSRF validation failed" }, { status: 403 })
    }

    const clientId = getClientIdentifier(request, { useSession: false })
    const rateLimitResult = await rateLimit(clientId, { windowMs: 60000, maxRequests: 20 })
    if (!rateLimitResult.allowed) {
      return NextResponse.json({ error: "Too many requests. Please try again later." }, { status: 429 })
    }

    // Logout is intentionally idempotent: an expired or already-revoked token
    // must still clear the cookie. Returning 401 here used to leave a stale
    // auth_token in the browser that shadowed every later request.
    const user = await getAuthenticatedUser(request)

    if (user && prisma) {
      try {
        await prisma.auditLog.create({
          data: {
            type: "logout",
            action: "User logged out",
            details: `User '${user.username}' logged out`,
            severity: "info",
            userId: user.id,
          },
        })
      } catch (error) {
        // Continue with logout even if audit log fails.
        console.error("Error creating logout audit log:", error)
      }
    }

    return clearAuthCookie(NextResponse.json({ message: "Logout successful" }))
  } catch (error) {
    console.error("Logout error:", error)
    return clearAuthCookie(NextResponse.json({ error: "Internal server error" }, { status: 500 }))
  }
}
