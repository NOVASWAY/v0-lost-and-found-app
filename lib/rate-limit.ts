import type { NextRequest } from "next/server"
import { prisma } from "./db"
import { verifyAccessToken } from "./jwt"

// Simple in-memory rate limiter
// For production, use Redis or a dedicated rate limiting service

interface RateLimitStore {
  [key: string]: {
    count: number
    resetTime: number
  }
}

const store: RateLimitStore = {}

// Keys are derived from user-controlled input (usernames, headers). Cap the
// length so a huge string cannot bloat the in-memory map or the DB table.
const MAX_IDENTIFIER_LENGTH = 200
function normalizeIdentifier(identifier: string): string {
  return identifier.length > MAX_IDENTIFIER_LENGTH
    ? identifier.slice(0, MAX_IDENTIFIER_LENGTH)
    : identifier
}

// Clean up old entries periodically. unref() so the timer never keeps a Node
// process (or the test runner) alive on its own.
const cleanupTimer = setInterval(() => {
  const now = Date.now()
  for (const key in store) {
    if (store[key].resetTime < now) {
      delete store[key]
    }
  }
}, 60000) // Clean up every minute
cleanupTimer.unref?.()

export interface RateLimitOptions {
  windowMs: number // Time window in milliseconds
  maxRequests: number // Maximum requests per window
}

export function rateLimit(
  identifier: string,
  options: RateLimitOptions = { windowMs: 60000, maxRequests: 100 }
): Promise<{ allowed: boolean; remaining: number; resetTime: number }> {
  const key = normalizeIdentifier(identifier)

  // Prefer shared limiter via DB when available.
  // If the DB isn't available (mock mode / local dev), fall back to in-memory.
  if (!prisma) {
    return Promise.resolve(rateLimitInMemory(key, options))
  }

  // A DB hiccup must not turn every request into a 500. Fall back to the
  // per-instance limiter, which is weaker but still throttles the caller.
  return rateLimitShared(key, options).catch(() => rateLimitInMemory(key, options))
}

function rateLimitInMemory(
  identifier: string,
  options: RateLimitOptions,
): { allowed: boolean; remaining: number; resetTime: number } {
  const now = Date.now()
  const key = identifier

  if (!store[key] || store[key].resetTime < now) {
    // Create new window
    store[key] = {
      count: 1,
      resetTime: now + options.windowMs,
    }
    return {
      allowed: true,
      remaining: options.maxRequests - 1,
      resetTime: store[key].resetTime,
    }
  }

  // Increment count
  store[key].count++

  if (store[key].count > options.maxRequests) {
    return {
      allowed: false,
      remaining: 0,
      resetTime: store[key].resetTime,
    }
  }

  return {
    allowed: true,
    remaining: options.maxRequests - store[key].count,
    resetTime: store[key].resetTime,
  }
}

async function rateLimitShared(
  identifier: string,
  options: RateLimitOptions,
): Promise<{ allowed: boolean; remaining: number; resetTime: number }> {
  // The table is created by migrations (see the RateLimitCounter model), so no
  // runtime DDL is needed and the app role can stay DML-only.
  const now = Date.now()
  const newResetTime = now + options.windowMs

  // Single atomic statement. The previous read-then-write version had a classic
  // race: N concurrent requests all read the same old count and all incremented
  // from it (or all reset the window), letting an attacker burst past the limit
  // by firing requests in parallel. ON CONFLICT ... DO UPDATE serializes the
  // increment inside the database, and RETURNING gives each caller the count it
  // actually produced (works on SQLite >= 3.35 and PostgreSQL).
  const rows = (await prisma.$queryRaw<
    Array<{ count: number | bigint; resetTime: number | bigint }>
  >`
    INSERT INTO rate_limit_counters (rate_key, count, reset_time)
    VALUES (${identifier}, 1, ${newResetTime})
    ON CONFLICT (rate_key) DO UPDATE SET
      count = CASE
        WHEN rate_limit_counters.reset_time <= ${now} THEN 1
        ELSE rate_limit_counters.count + 1
      END,
      reset_time = CASE
        WHEN rate_limit_counters.reset_time <= ${now} THEN ${newResetTime}
        ELSE rate_limit_counters.reset_time
      END
    RETURNING count, reset_time as "resetTime"
  `) as Array<{ count: number | bigint; resetTime: number | bigint }>

  const count = Number(rows?.[0]?.count ?? 1)
  // reset_time is stored as BIGINT and may come back as a BigInt value;
  // normalize to a plain number so callers can use it in `new Date(...)`.
  const sharedResetTime = Number(rows?.[0]?.resetTime ?? newResetTime)

  const allowed = count <= options.maxRequests
  return {
    allowed,
    remaining: Math.max(options.maxRequests - count, 0),
    resetTime: sharedResetTime,
  }
}

// Clear the counter for an identifier (e.g. reset failed-login attempts after a
// successful login). Best-effort: failures are swallowed so a stale counter can
// never break the happy path.
export async function resetRateLimit(identifier: string): Promise<void> {
  const key = normalizeIdentifier(identifier)
  if (!prisma) {
    delete store[key]
    return
  }
  try {
    await prisma.$executeRaw`
      DELETE FROM rate_limit_counters
      WHERE rate_key = ${key}
    `
  } catch {
    // Ignore — the limiter is defense-in-depth, not a hard dependency.
  }
}

// Get client identifier from request.
// Keys on the session user id when a valid auth_token cookie is present so a
// shared IP (e.g. the whole church office behind NAT) isn't throttled as one
// actor; otherwise falls back to the client IP. Callers that must limit per
// network origin (login, logout) pass `{ useSession: false }` — otherwise a
// caller who already holds any session cookie gets a fresh counter keyed by
// user id and escapes the per-IP login throttle.
export function getClientIdentifier(
  request: NextRequest,
  options: { useSession?: boolean } = {}
): string {
  if (options.useSession !== false) {
    const token = request.cookies?.get("auth_token")?.value
    if (token) {
      const payload = verifyAccessToken(token)
      if (payload?.sub) return `user:${payload.sub}`
    }
  }

  // Fall back to IP address. Never trust the client-supplied first X-Forwarded-For
  // entry — on Vercel/proxies the real client IP is the LAST entry of the chain
  // (or x-vercel-forwarded-for / x-real-ip). Using the first entry lets an
  // attacker rotate spoofed IPs to defeat per-IP rate limits entirely.
  //
  // These headers are set by the platform/proxy. A self-hosted deployment with
  // no proxy in front should set TRUST_PROXY_HEADERS=false so clients cannot
  // rotate a fake IP per request to bypass the limiter.
  if (process.env.TRUST_PROXY_HEADERS === "false") {
    return "ip:unknown"
  }

  const rawIp =
    request.headers.get("x-vercel-forwarded-for")?.split(",").pop()?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    request.headers.get("x-forwarded-for")?.split(",").pop()?.trim() ||
    ""
  const ip = normalizeIp(rawIp) ?? "unknown"
  return `ip:${ip}`
}

// Accept only plausible IPv4/IPv6 characters and a sane length so a spoofed
// header cannot inject arbitrary text (or megabytes) into rate-limit keys.
function normalizeIp(raw: string): string | null {
  if (!raw || raw.length > 64) return null
  return /^[0-9a-fA-F:.]+$/.test(raw) ? raw : null
}
