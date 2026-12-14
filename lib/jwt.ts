import crypto from "crypto"

// Single source of truth for the session lifetime. The JWT `exp` and the
// auth_token cookie `maxAge` must always agree, otherwise the browser keeps a
// cookie that the server already rejects (or drops one that is still valid).
export const SESSION_TTL_SECONDS = 8 * 60 * 60
export const AUTH_COOKIE_NAME = "auth_token"

// A JWT we issue is ~300 bytes. Anything dramatically larger is either an
// attack (memory/parse pressure) or a malformed token; reject before parsing.
const MAX_TOKEN_LENGTH = 4096

// Tolerated clock skew when checking `iat` (seconds).
const CLOCK_SKEW_SECONDS = 60

type JwtPayload = {
  sub: string
  role: string
  username: string
  name: string
  tokenVersion: number
  iat: number
  exp: number
}

const base64UrlEncode = (input: Buffer | string): string => {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8")
  // base64url = base64 with +/ replaced and = stripped
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "")
}

const base64UrlDecode = (input: string): Buffer => {
  // Convert base64url -> base64
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4)
  return Buffer.from(base64, "base64")
}

const getJwtSecret = (): string => {
  const secret = process.env.JWT_SECRET
  if (!secret || typeof secret !== "string") {
    throw new Error(
      "Missing or invalid JWT_SECRET environment variable. " +
      "Set JWT_SECRET to a secure random string of at least 32 characters. " +
      "Example: openssl rand -hex 32"
    )
  }
  // Reject obviously placeholder/known values so they can never be used in production.
  const placeholder = /dev-jwt-secret|your-secure|change-in-production|changeme|password/i
  if (placeholder.test(secret)) {
    throw new Error(
      "JWT_SECRET appears to be a placeholder/weak value. " +
      "Generate a strong random secret (e.g. `openssl rand -hex 32`) and set JWT_SECRET."
    )
  }
  // HS256 keys shorter than 32 bytes (256 bits) are below the security level
  // of the signature itself and are feasible to brute-force offline.
  if (secret.length < 32) {
    throw new Error(
      "JWT_SECRET is too short (minimum 32 characters). " +
      "Generate a strong random secret with `openssl rand -hex 32`."
    )
  }
  return secret
}

export function signAccessToken(payload: Omit<JwtPayload, "iat" | "exp">, opts?: { ttlSeconds?: number }): string {
  // Default TTL (8h) matches the auth_token cookie maxAge set in the login route
  // so sessions are not force-expired while the cookie is still valid.
  const ttlSeconds = opts?.ttlSeconds ?? SESSION_TTL_SECONDS
  const now = Math.floor(Date.now() / 1000)

  const fullPayload: JwtPayload = {
    ...payload,
    iat: now,
    exp: now + ttlSeconds,
  }

  const header = { alg: "HS256", typ: "JWT" }

  const encodedHeader = base64UrlEncode(JSON.stringify(header))
  const encodedPayload = base64UrlEncode(JSON.stringify(fullPayload))

  const secret = getJwtSecret()
  const data = `${encodedHeader}.${encodedPayload}`
  const signature = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest()

  const encodedSignature = base64UrlEncode(signature)
  return `${data}.${encodedSignature}`
}

export function verifyAccessToken(token: string): JwtPayload | null {
  try {
    if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      return null
    }

    const parts = token.split(".")
    if (parts.length !== 3) return null

    const [encodedHeader, encodedPayload, encodedSignature] = parts
    // Reject a token whose header advertises a different algorithm. We always
    // verify with HMAC-SHA256 anyway, so this can't be exploited for alg
    // confusion, but refusing "none"/RS256 tokens early is clearer and safer.
    let header: { alg?: unknown } | null = null
    try {
      header = JSON.parse(base64UrlDecode(encodedHeader).toString("utf8"))
    } catch {
      return null
    }
    if (!header || header.alg !== "HS256") return null

    const secret = getJwtSecret()

    const data = `${encodedHeader}.${encodedPayload}`
    const expectedSig = crypto.createHmac("sha256", secret).update(data).digest()
    const actualSig = base64UrlDecode(encodedSignature)

    if (actualSig.length !== expectedSig.length) return null
    const equal = crypto.timingSafeEqual(actualSig, expectedSig)
    if (!equal) return null

    const payloadStr = base64UrlDecode(encodedPayload).toString("utf8")
    const payload = JSON.parse(payloadStr) as Partial<JwtPayload>

    if (typeof payload?.sub !== "string" || !payload.sub) return null
    if (typeof payload.role !== "string" || !payload.role) return null
    if (typeof payload.username !== "string" || !payload.username) return null
    if (typeof payload.name !== "string") return null
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null
    if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) return null
    if (typeof payload.tokenVersion !== "number" || !Number.isInteger(payload.tokenVersion)) return null

    const now = Math.floor(Date.now() / 1000)
    if (payload.exp <= now) return null
    // A token issued in the future is malformed (or from a server with a
    // wildly wrong clock); reject beyond a small skew allowance.
    if (payload.iat > now + CLOCK_SKEW_SECONDS) return null
    if (payload.exp <= payload.iat) return null

    return payload as JwtPayload
  } catch {
    return null
  }
}

