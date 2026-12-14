"use client"

import type React from "react"
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"

// Production user type
export interface User {
  id: string
  name: string
  username: string
  role: "admin" | "volunteer" | "user"
  vaultPoints: number
  rank: number
  itemsUploaded: number
  claimsSubmitted: number
  attendanceCount: number
  serviceCount: number
  // Optional client-side fields used by some UI components.
  orders?: Array<{ status: string }>
  claimedItems?: Array<unknown>
}

export type LoginResult =
  | { ok: true; user: User }
  | { ok: false; error: string; status?: number }

interface AuthContextType {
  user: User | null
  isAuthenticated: boolean
  /** True until the initial server-side session check resolves. */
  isLoading: boolean
  login: (username: string, password: string, opts?: { redirect?: boolean }) => Promise<LoginResult>
  logout: () => Promise<void>
  changePassword: (currentPassword: string, newPassword: string) => Promise<boolean>
  /** Re-validate the cookie session against the server (e.g. after tab focus). */
  refreshSession: (options?: { force?: boolean }) => Promise<void>
}

const AuthContext = createContext<AuthContextType | undefined>(undefined)

// Session security: clear the session after 30 minutes of inactivity. The
// httpOnly cookie is the real credential, so idle expiry also calls the logout
// endpoint — otherwise the cookie would silently re-authenticate the user.
const SESSION_TIMEOUT = 30 * 60 * 1000 // 30 minutes
const ACTIVITY_THROTTLE = 5_000
const REVALIDATE_THROTTLE = 60_000
const AUTH_CHANNEL_NAME = "vault-auth"
const AUTH_EVENT_KEY = "vault-auth-event"

const USER_CACHE_KEY = "user"
const USER_ID_CACHE_KEY = "userId"

function roleHome(role?: string): string {
  if (role === "admin") return "/admin"
  if (role === "volunteer") return "/volunteer/dashboard"
  return "/dashboard"
}

function isUser(value: unknown): value is User {
  if (!value || typeof value !== "object") return false
  const candidate = value as Partial<User>
  return (
    typeof candidate.id === "string" &&
    typeof candidate.name === "string" &&
    typeof candidate.username === "string" &&
    (candidate.role === "admin" || candidate.role === "volunteer" || candidate.role === "user")
  )
}

function readCachedUser(): User | null {
  if (typeof window === "undefined") return null
  try {
    const raw = sessionStorage.getItem(USER_CACHE_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!isUser(parsed)) {
      clearCachedUser()
      return null
    }
    return parsed
  } catch {
    clearCachedUser()
    return null
  }
}

function cacheUser(user: User): void {
  if (typeof window === "undefined") return
  try {
    sessionStorage.setItem(USER_CACHE_KEY, JSON.stringify(user))
    sessionStorage.setItem(USER_ID_CACHE_KEY, user.id)
  } catch {
    /* storage may be unavailable (private mode / quota) — cookie auth still works */
  }
}

function clearCachedUser(): void {
  if (typeof window === "undefined") return
  try {
    sessionStorage.removeItem(USER_CACHE_KEY)
    sessionStorage.removeItem(USER_ID_CACHE_KEY)
  } catch {
    /* ignore */
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [isAuthenticated, setIsAuthenticated] = useState(false)
  const [isLoading, setIsLoading] = useState(true)
  const router = useRouter()

  const userRef = useRef<User | null>(null)
  // Incremented on every local login/logout. A response from a /me request that
  // started before the change is discarded instead of clobbering the new state.
  const epochRef = useRef(0)
  const sessionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastActivityRef = useRef(0)
  const lastRevalidateRef = useRef(0)
  const loginInFlightRef = useRef<Promise<LoginResult> | null>(null)
  const revalidateInFlightRef = useRef<Promise<void> | null>(null)
  // Monotonic id of the newest /me check, so an older (superseded) response
  // cannot clear the slot belonging to a newer one.
  const revalidateSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const channelRef = useRef<BroadcastChannel | null>(null)

  const applyUser = useCallback((next: User | null) => {
    userRef.current = next
    setUser(next)
    setIsAuthenticated(!!next)
    if (next) cacheUser(next)
    else clearCachedUser()
  }, [])

  const clearSession = useCallback(() => {
    epochRef.current += 1
    if (sessionTimerRef.current) {
      clearTimeout(sessionTimerRef.current)
      sessionTimerRef.current = null
    }
    applyUser(null)
    setIsLoading(false)
  }, [applyUser])

  const postAuthEvent = useCallback((type: "login" | "logout") => {
    try {
      channelRef.current?.postMessage({ type })
    } catch {
      /* channel closed */
    }
    // Fallback for browsers without BroadcastChannel: the storage event is
    // delivered to other tabs only, never to this one.
    try {
      localStorage.setItem(AUTH_EVENT_KEY, JSON.stringify({ type, at: Date.now() }))
    } catch {
      /* ignore */
    }
  }, [])

  const resetSessionTimeout = useCallback(() => {
    // Never arm an idle logout while signed out — otherwise an idle visit to a
    // public page would fire a logout and a redirect 30 minutes later.
    if (!userRef.current) return
    if (sessionTimerRef.current) clearTimeout(sessionTimerRef.current)

    sessionTimerRef.current = setTimeout(() => {
      sessionTimerRef.current = null
      // Clear the httpOnly cookie server-side too; clearing UI state alone
      // would leave a valid cookie that re-authenticates on the next request.
      try {
        fetch("/api/auth/logout", {
          method: "POST",
          credentials: "same-origin",
          keepalive: true,
        }).catch(() => {})
      } catch {
        /* ignore */
      }
      clearSession()
      postAuthEvent("logout")
      router.replace("/login?expired=1")
    }, SESSION_TIMEOUT)
  }, [clearSession, postAuthEvent, router])

  const refreshSession = useCallback((options?: { force?: boolean }): Promise<void> => {
    // Single-flight: several triggers (mount, tab focus, another tab logging in)
    // can fire at once; they should share one request rather than race.
    if (options?.force) {
      // Another tab just changed the session. A check that is already in flight
      // was sent before that change, so its 401 must be discarded (bump the
      // epoch) and a fresh request issued against the new cookie.
      epochRef.current += 1
      revalidateInFlightRef.current = null
    } else if (revalidateInFlightRef.current) {
      return revalidateInFlightRef.current
    }

    const seq = ++revalidateSeqRef.current
    const request = (async () => {
      const epoch = epochRef.current
      try {
        const response = await fetch("/api/auth/me", {
          credentials: "same-origin",
          cache: "no-store",
          headers: { "Content-Type": "application/json" },
        })

        if (epoch !== epochRef.current || !mountedRef.current) return

        // A revoked/expired session is authoritative: drop the cached UI.
        if (response.status === 401 || response.status === 403) {
          clearSession()
          return
        }

        // Transient server/network trouble must not log a user out of the UI;
        // the server still enforces every API call. Keep the optimistic cache.
        if (!response.ok) {
          setIsLoading(false)
          return
        }

        const data = await response.json()
        if (epoch !== epochRef.current || !mountedRef.current) return

        if (isUser(data?.user)) {
          applyUser(data.user)
          setIsLoading(false)
          resetSessionTimeout()
        } else {
          clearSession()
        }
      } catch {
        if (epoch === epochRef.current && mountedRef.current) setIsLoading(false)
      } finally {
        // Only clear the slot if no newer check replaced this one.
        if (revalidateSeqRef.current === seq) revalidateInFlightRef.current = null
      }
    })()

    revalidateInFlightRef.current = request
    return request
  }, [applyUser, clearSession, resetSessionTimeout])

  // Initial session restore + activity listeners. Runs once on mount.
  useEffect(() => {
    mountedRef.current = true

    // Optimistically restore the cached profile for instant UI, then validate
    // the real session server-side against the httpOnly cookie.
    const cachedUser = readCachedUser()
    if (cachedUser) {
      userRef.current = cachedUser
      setUser(cachedUser)
      setIsAuthenticated(true)
    }

    void refreshSession()

    const handleActivity = () => {
      const now = Date.now()
      if (now - lastActivityRef.current < ACTIVITY_THROTTLE) return
      lastActivityRef.current = now
      resetSessionTimeout()
    }

    const handleVisibility = () => {
      if (document.visibilityState !== "visible") return
      resetSessionTimeout()

      const now = Date.now()
      if (now - lastRevalidateRef.current < REVALIDATE_THROTTLE) return
      lastRevalidateRef.current = now
      void refreshSession()
    }

    window.addEventListener("pointerdown", handleActivity, { passive: true })
    window.addEventListener("keydown", handleActivity)
    window.addEventListener("touchstart", handleActivity, { passive: true })
    window.addEventListener("scroll", handleActivity, { passive: true })
    document.addEventListener("visibilitychange", handleVisibility)

    return () => {
      mountedRef.current = false
      window.removeEventListener("pointerdown", handleActivity)
      window.removeEventListener("keydown", handleActivity)
      window.removeEventListener("touchstart", handleActivity)
      window.removeEventListener("scroll", handleActivity)
      document.removeEventListener("visibilitychange", handleVisibility)
      if (sessionTimerRef.current) {
        clearTimeout(sessionTimerRef.current)
        sessionTimerRef.current = null
      }
    }
  }, [refreshSession, resetSessionTimeout])

  // Cross-tab session sync: logging out in one tab must not leave other tabs
  // showing a signed-in UI backed by a cookie that no longer exists.
  useEffect(() => {
    if (typeof window === "undefined") return

    try {
      channelRef.current = new BroadcastChannel(AUTH_CHANNEL_NAME)
    } catch {
      channelRef.current = null
    }

    const handleAuthEvent = (type: unknown) => {
      if (type === "logout") {
        const wasSignedIn = !!userRef.current
        clearSession()
        // Only yank tabs that were actually showing a session; an anonymous tab
        // (e.g. the public landing page) should not be navigated away.
        if (wasSignedIn) router.replace("/login")
      } else if (type === "login") {
        void refreshSession({ force: true })
      }
    }

    const onMessage = (event: MessageEvent) => handleAuthEvent(event.data?.type)

    const onStorage = (event: StorageEvent) => {
      if (event.key !== AUTH_EVENT_KEY || !event.newValue) return
      try {
        const payload = JSON.parse(event.newValue) as { type?: unknown; at?: unknown }
        if (typeof payload.at !== "number" || Date.now() - payload.at > 10_000) return
        handleAuthEvent(payload.type)
      } catch {
        /* ignore malformed cross-tab messages */
      }
    }

    channelRef.current?.addEventListener("message", onMessage)
    window.addEventListener("storage", onStorage)

    return () => {
      channelRef.current?.removeEventListener("message", onMessage)
      channelRef.current?.close()
      channelRef.current = null
      window.removeEventListener("storage", onStorage)
    }
  }, [clearSession, refreshSession, router])

  const login = useCallback(
    (username: string, password: string, opts?: { redirect?: boolean }): Promise<LoginResult> => {
      // Deduplicate concurrent submits: a double click must not fire two logins
      // whose responses can land out of order.
      if (loginInFlightRef.current) return loginInFlightRef.current

      const request = (async (): Promise<LoginResult> => {
        const startEpoch = epochRef.current
        try {
          const response = await fetch("/api/auth/login", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username, password }),
          })

          const data = await response.json().catch(() => ({} as Record<string, unknown>))

          if (!response.ok || !isUser(data?.user)) {
            const message =
              typeof data?.error === "string" && data.error.trim()
                ? data.error
                : "Invalid username or password."
            return { ok: false, error: message, status: response.status }
          }

          // A logout that happened while this request was in flight wins: do not
          // resurrect the session in the UI after the user asked to leave. The
          // server may still have just set a fresh cookie, so clear it again.
          if (epochRef.current !== startEpoch) {
            try {
              await fetch("/api/auth/logout", {
                method: "POST",
                credentials: "same-origin",
                keepalive: true,
              })
            } catch {
              /* best effort */
            }
            return { ok: false, error: "Session changed. Please sign in again." }
          }

          // Invalidate any /me request that started before this login so its
          // (stale) 401 cannot immediately sign the user back out.
          epochRef.current += 1
          applyUser(data.user)
          setIsLoading(false)
          resetSessionTimeout()
          postAuthEvent("login")

          if (opts?.redirect !== false) {
            router.push(roleHome(data.user.role))
          }

          return { ok: true, user: data.user }
        } catch {
          return { ok: false, error: "Network error. Please check your connection and try again." }
        } finally {
          loginInFlightRef.current = null
        }
      })()

      loginInFlightRef.current = request
      return request
    },
    [applyUser, postAuthEvent, resetSessionTimeout, router]
  )

  const logout = useCallback(async (): Promise<void> => {
    clearSession()
    postAuthEvent("logout")

    // Wait for the server to clear the cookie before navigating, so a fast
    // re-login cannot have its fresh cookie wiped by a late logout response.
    // keepalive lets the request finish even if the page unloads; the timeout
    // keeps a hung network from trapping the user in a signed-in UI.
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 3000)
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "same-origin",
        keepalive: true,
        signal: controller.signal,
      })
    } catch {
      /* network errors must not trap the user in a signed-in UI */
    } finally {
      clearTimeout(timeout)
    }

    router.push("/login")
  }, [clearSession, postAuthEvent, router])

  const changePassword = useCallback(
    async (currentPassword: string, newPassword: string): Promise<boolean> => {
      if (!userRef.current) return false

      try {
        // Auth comes from the httpOnly session cookie.
        const response = await fetch("/api/auth/change-password", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          credentials: "same-origin",
          body: JSON.stringify({
            currentPassword,
            newPassword,
          }),
        })

        if (!response.ok) {
          return false
        }

        // Other tabs still hold the previous tokenVersion, which the server just
        // revoked. Nudge them to revalidate so they drop the dead session instead
        // of showing a signed-in UI backed by an invalid cookie.
        postAuthEvent("login")
        return true
      } catch {
        return false
      }
    },
    [postAuthEvent]
  )

  return (
    <AuthContext.Provider
      value={{ user, isAuthenticated, isLoading, login, logout, changePassword, refreshSession }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider")
  }
  return context
}
