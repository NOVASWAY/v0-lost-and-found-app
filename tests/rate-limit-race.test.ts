import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { rateLimit, resetRateLimit } from "../lib/rate-limit"
import { prisma } from "../lib/db"

// Integration tests for the shared (DB-backed) rate limiter. The old
// read-then-write implementation let a concurrent burst slip past the limit;
// these tests exercise the atomic upsert against the real database.

const KEY = `test-race-${Date.now().toString(36)}`

describe("rateLimit (shared store)", () => {
  beforeEach(async () => {
    await resetRateLimit(KEY)
  })

  afterAll(async () => {
    await resetRateLimit(KEY)
    await prisma.$disconnect()
  })

  it("does not allow a concurrent burst past maxRequests", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, () => rateLimit(KEY, { windowMs: 60_000, maxRequests: 5 }))
    )

    expect(results.filter((r) => r.allowed)).toHaveLength(5)
    // Each caller observes the count it actually produced, not a shared snapshot.
    expect(
      results
        .filter((r) => r.allowed)
        .map((r) => r.remaining)
        .sort((a, b) => a - b)
    ).toEqual([0, 1, 2, 3, 4])
  })

  it("starts a fresh window once the stored window has expired", async () => {
    const first = await rateLimit(KEY, { windowMs: 60_000, maxRequests: 1 })
    expect(first.allowed).toBe(true)

    const blocked = await rateLimit(KEY, { windowMs: 60_000, maxRequests: 1 })
    expect(blocked.allowed).toBe(false)

    await prisma.$executeRaw`
      UPDATE rate_limit_counters
      SET reset_time = ${Date.now() - 1_000}
      WHERE rate_key = ${KEY}
    `

    const afterExpiry = await rateLimit(KEY, { windowMs: 60_000, maxRequests: 1 })
    expect(afterExpiry.allowed).toBe(true)
    expect(afterExpiry.remaining).toBe(0)
    expect(afterExpiry.resetTime).toBeGreaterThan(Date.now())
  })
})
