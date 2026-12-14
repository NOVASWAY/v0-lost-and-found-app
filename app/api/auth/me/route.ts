import { NextRequest, NextResponse } from "next/server"
import { prisma } from "@/lib/db"
import { requireAuth } from "@/lib/auth-middleware"
import { refreshUserRanks } from "@/lib/ranking"
import { rateLimit, getClientIdentifier } from "@/lib/rate-limit"

// GET current user - restores the client session from the httpOnly cookie.
export async function GET(request: NextRequest) {
  try {
    const authResult = await requireAuth(request)
    if (authResult instanceof NextResponse) {
      return authResult
    }

    if (!prisma) {
      return NextResponse.json({ error: "Database connection unavailable" }, { status: 503 })
    }

    const rateLimitResult = await rateLimit(getClientIdentifier(request), {
      windowMs: 60000,
      maxRequests: 120,
    })
    if (!rateLimitResult.allowed) {
      return NextResponse.json({ error: "Too many requests. Please try again later." }, { status: 429 })
    }

    // Ranking is a side effect of reading the profile, not a reason to fail the
    // request. It is also throttled/single-flighted inside refreshUserRanks.
    try {
      await refreshUserRanks()
    } catch (rankError) {
      console.error("Rank refresh failed:", rankError)
    }

    const user = await prisma.user.findUnique({
      where: { id: authResult.user.id },
      select: {
        id: true,
        name: true,
        username: true,
        role: true,
        itemsUploaded: true,
        claimsSubmitted: true,
        joinedAt: true,
        vaultPoints: true,
        rank: true,
        attendanceCount: true,
        serviceCount: true,
        createdAt: true,
        updatedAt: true,
        orders: {
          select: { status: true },
        },
      },
    })

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 401 })
    }

    const response = NextResponse.json({ user })
    response.headers.set("Cache-Control", "no-store, max-age=0")
    response.headers.set("Pragma", "no-cache")
    return response
  } catch (error) {
    console.error("Get current user error:", error)
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}
