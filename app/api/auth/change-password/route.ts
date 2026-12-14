import { NextRequest, NextResponse } from "next/server"
import { prisma } from "@/lib/db"
import { comparePassword, hashPassword } from "@/lib/db"
import { changePasswordSchema, validateAndSanitize } from "@/lib/validation"
import { rateLimit, getClientIdentifier } from "@/lib/rate-limit"
import { requireAuth } from "@/lib/auth-middleware"
import { assertSameOrigin, readJsonBody } from "@/lib/security"
import { AUTH_COOKIE_NAME, SESSION_TTL_SECONDS, signAccessToken } from "@/lib/jwt"

export async function POST(request: NextRequest) {
  try {
    const authResult = await requireAuth(request)
    if (authResult instanceof NextResponse) {
      return authResult
    }

    if (!assertSameOrigin(request)) {
      return NextResponse.json({ error: "CSRF validation failed" }, { status: 403 })
    }

    // Rate limiting - stricter for password changes
    const clientId = getClientIdentifier(request)
    const rateLimitResult = await rateLimit(clientId, { windowMs: 300000, maxRequests: 5 }) // 5 attempts per 5 minutes
    if (!rateLimitResult.allowed) {
      return NextResponse.json({ error: "Too many password change attempts. Please try again later." }, { status: 429 })
    }

    const jsonBody = await readJsonBody(request)
    if (!jsonBody.ok) {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
    }
    const body = jsonBody.data
    const validation = validateAndSanitize(changePasswordSchema, body)

    if (!validation.success) {
      return NextResponse.json({ error: validation.error }, { status: 400 })
    }

    const { currentPassword, newPassword } = validation.data
    const userId = authResult.user.id

    const user = await prisma.user.findUnique({
      where: { id: userId },
    })

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 })
    }

    // Verify current password
    const isValidPassword = await comparePassword(currentPassword, user.password)

    if (!isValidPassword) {
      return NextResponse.json({ error: "Current password is incorrect" }, { status: 401 })
    }

    // Hash new password
    const hashedPassword = await hashPassword(newPassword)

    // Bump tokenVersion to revoke every existing session (other devices/browsers).
    //
    // Conditional on the tokenVersion we just read: two concurrent requests that
    // both passed the password check must not both increment it. Without the
    // guard, both responses issue cookies with different versions and the one
    // that arrives last can be stale, logging the user straight back out.
    const { count } = await prisma.user.updateMany({
      where: { id: userId, tokenVersion: user.tokenVersion },
      data: { password: hashedPassword, tokenVersion: { increment: 1 } },
    })

    if (count === 0) {
      return NextResponse.json(
        { error: "Password was changed by another request. Please sign in again." },
        { status: 409 }
      )
    }

    const nextTokenVersion = user.tokenVersion + 1

    // Best-effort audit: a logging failure must not turn a completed password
    // change into a 500 that makes the user retry (and fail the old password).
    try {
      await prisma.auditLog.create({
        data: {
          type: "user_password_changed",
          action: "Password changed",
          details: "User password updated",
          severity: "info",
          userId: user.id,
        },
      })
    } catch (auditError) {
      console.error("Password change audit write failed:", auditError)
    }

    // Issue a fresh cookie carrying the new tokenVersion so the current session
    // stays active while all previously issued tokens are now invalid.
    const newToken = signAccessToken({
      sub: user.id,
      role: user.role,
      username: user.username,
      name: user.name,
      tokenVersion: nextTokenVersion,
    })

    const response = NextResponse.json({ message: "Password changed successfully" })
    response.cookies.set(AUTH_COOKIE_NAME, newToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: SESSION_TTL_SECONDS,
    })
    response.headers.set("Cache-Control", "no-store, max-age=0")
    response.headers.set("Pragma", "no-cache")

    return response
  } catch (error) {
    console.error("Change password error:", error)
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}
