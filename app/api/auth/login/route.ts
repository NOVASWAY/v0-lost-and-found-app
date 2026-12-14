import { NextRequest, NextResponse } from "next/server"
import { prisma } from "@/lib/db"
import { comparePassword } from "@/lib/db"
import { loginSchema, validateAndSanitize } from "@/lib/validation"
import { rateLimit, resetRateLimit, getClientIdentifier } from "@/lib/rate-limit"
import { AUTH_COOKIE_NAME, SESSION_TTL_SECONDS, signAccessToken } from "@/lib/jwt"
import { assertSameOrigin, readJsonBody } from "@/lib/security"

// A valid bcrypt hash of a throwaway string. Used to equalize the bcrypt timing
// for unknown usernames so an attacker cannot enumerate accounts via response time.
const DUMMY_PASSWORD_HASH =
  "$2b$10$JtcNr0iq/uWvfuMZPhaA5.joby.YGJAM5gDRs6Yr/oTKwTUwmLgtO"

const LOGIN_WINDOW_MS = 15 * 60 * 1000 // 15 minutes
const MAX_LOGIN_FAILURES = 5
const IP_WINDOW_MS = 60 * 1000
const MAX_IP_ATTEMPTS = 5

// Auth responses are per-user and must never be cached by a browser, proxy, or
// CDN. Without this, a shared cache could replay one user's session payload.
function noStore(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", "no-store, max-age=0")
  response.headers.set("Pragma", "no-cache")
  return response
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return noStore(NextResponse.json(body, { status, headers }))
}

function retryAfterSeconds(resetTime: number): string {
  return String(Math.max(1, Math.ceil((resetTime - Date.now()) / 1000)))
}

export async function POST(request: NextRequest) {
  try {
    // CSRF: only accept login attempts originating from this site.
    if (!assertSameOrigin(request)) {
      return json({ error: "Forbidden - Cross-site request rejected" }, 403)
    }

    // Rate limiting - stricter for login (5 attempts per minute per client).
    // Always keyed on IP: a pre-existing session cookie must not grant a
    // separate login bucket that bypasses the per-IP throttle.
    const clientId = getClientIdentifier(request, { useSession: false })
    const rateLimitResult = await rateLimit(clientId, {
      windowMs: IP_WINDOW_MS,
      maxRequests: MAX_IP_ATTEMPTS,
    })

    if (!rateLimitResult.allowed) {
      return json(
        { error: "Too many login attempts. Please try again later." },
        429,
        {
          "X-RateLimit-Limit": String(MAX_IP_ATTEMPTS),
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": new Date(rateLimitResult.resetTime).toISOString(),
          "Retry-After": retryAfterSeconds(rateLimitResult.resetTime),
        }
      )
    }

    const jsonBody = await readJsonBody(request)
    if (!jsonBody.ok) {
      return json({ error: "Invalid JSON body" }, 400)
    }
    const body = jsonBody.data
    const validation = validateAndSanitize(loginSchema, body)

    if (!validation.success) {
      return json({ error: validation.error }, 400)
    }

    const { username, password } = validation.data

    if (!prisma) {
      return json({ error: "Database connection unavailable" }, 503)
    }

    // Account lockout: after MAX_LOGIN_FAILURES failed attempts within the
    // window, the account is locked until the window elapses. Keyed on the
    // (normalized) username rather than IP so distributed brute-force from many
    // IPs is still throttled.
    const lockoutKey = `login-fail:${username.toLowerCase()}`
    const lockoutCheck = await rateLimit(lockoutKey, {
      windowMs: LOGIN_WINDOW_MS,
      maxRequests: MAX_LOGIN_FAILURES,
    })
    if (!lockoutCheck.allowed) {
      try {
        await prisma.auditLog.create({
          data: {
            type: "login",
            action: "Login blocked",
            details: `Login for '${username}' blocked by lockout until ${new Date(lockoutCheck.resetTime).toISOString()}`,
            severity: "warning",
          },
        })
      } catch (auditError) {
        console.error("Login audit write failed:", auditError)
      }
      return json(
        {
          error: `Account temporarily locked. Try again after ${new Date(lockoutCheck.resetTime).toLocaleTimeString()}.`,
        },
        429,
        { "Retry-After": retryAfterSeconds(lockoutCheck.resetTime) }
      )
    }

    const recordFailure = async () => {
      // Do not record whether the username existed — that would recreate
      // account enumeration in the audit trail even though the HTTP body is generic.
      try {
        await prisma.auditLog.create({
          data: {
            type: "login",
            action: "Login failed",
            details: `Failed login attempt for '${username}'`,
            severity: "warning",
          },
        })
      } catch (auditError) {
        // Auditing must never change the outcome of a login attempt.
        console.error("Login audit write failed:", auditError)
      }
    }

    try {
      const user = await prisma.user.findUnique({
        where: { username },
      })

      // Always run a bcrypt compare (real user's hash or a dummy hash) so the
      // response time does not reveal whether the username exists.
      const passwordHash = user?.password ?? DUMMY_PASSWORD_HASH
      const isValidPassword = await comparePassword(password, passwordHash)

      if (!user || !isValidPassword) {
        await recordFailure()
        return json({ error: "Invalid credentials" }, 401)
      }

      // Clear the failed-attempt counter on success.
      await resetRateLimit(lockoutKey)

      // Add audit log for successful login. Best-effort: a failed audit write
      // must not deny a user a valid session.
      try {
        await prisma.auditLog.create({
          data: {
            type: "login",
            action: "User logged in",
            details: `User '${user.username}' (${user.role}) logged in successfully`,
            severity: "info",
            userId: user.id,
          },
        })
      } catch (auditError) {
        console.error("Login audit write failed:", auditError)
      }

      const accessToken = signAccessToken({
        sub: user.id,
        role: user.role,
        username: user.username,
        name: user.name,
        tokenVersion: user.tokenVersion,
      })

      // Profile fields only — never return password hash or tokenVersion.
      const safeUser = {
        id: user.id,
        name: user.name,
        username: user.username,
        role: user.role,
        itemsUploaded: user.itemsUploaded,
        claimsSubmitted: user.claimsSubmitted,
        joinedAt: user.joinedAt,
        vaultPoints: user.vaultPoints,
        rank: user.rank,
        attendanceCount: user.attendanceCount,
        serviceCount: user.serviceCount,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      }

      const response = json(
        {
          user: safeUser,
          // Lets the client schedule its idle timeout against the real session
          // lifetime instead of guessing.
          expiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString(),
          message: "Login successful",
        },
        200,
        {
          "X-RateLimit-Limit": String(MAX_IP_ATTEMPTS),
          "X-RateLimit-Remaining": rateLimitResult.remaining.toString(),
          "X-RateLimit-Reset": new Date(rateLimitResult.resetTime).toISOString(),
        }
      )

      // The access token is delivered ONLY via an httpOnly cookie so it can never be
      // read or stored by client-side JavaScript (mitigates token theft via XSS).
      response.cookies.set(AUTH_COOKIE_NAME, accessToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/",
        maxAge: SESSION_TTL_SECONDS,
      })

      return response
    } catch (dbError) {
      console.error("Database error during login:", dbError)
      return json({ error: "Database error during authentication" }, 503)
    }
  } catch (error) {
    console.error("Login error:", error)
    return json({ error: "Internal server error" }, 500)
  }
}
