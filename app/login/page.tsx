"use client"

import type React from "react"

import { useState, useEffect, useCallback, useRef } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { AlertTriangle, ArrowLeft, Eye, EyeOff, Lock, ShieldCheck, User } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useAuth } from "@/lib/auth-context"
import { useToast } from "@/hooks/use-toast"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { ThemeToggle } from "@/components/theme-toggle"
import { RubiksSafe } from "@/components/rubiks-safe"
import { cn } from "@/lib/utils"
import { VaultBackground } from "@/components/vault-background"

type Phase = "idle" | "running" | "unlocking"

// Timing (ms) for the cinematic "granting access" pause after login.
const UNLOCK_DELAY = 3050 // vault door swings open
const NAVIGATE_DELAY = 4800 // then route to the user's dashboard

// Deterministic starfield keeps the animated login surface stable across SSR and hydration.
const STARFIELD = Array.from({ length: 60 }, (_, i) => {
  const seed = (i * 37 + 17) % 101
  const secondary = (i * 61 + 29) % 101
  return {
    id: i,
    left: seed,
    top: secondary,
    size: 1 + ((i * 17) % 100) / 100,
    duration: 9 + ((i * 13) % 160) / 10,
    delay: -((i * 19) % 240) / 10,
    opacity: 0.15 + ((i * 23) % 45) / 100,
    driftX: (((i * 29) % 60) - 30),
    driftY: -30 - ((i * 31) % 80),
  }
})

const KEY_STATUS = (len: number): { label: string; tone: string } => {
  if (len === 0) return { label: "IDLE — AWAITING INPUT", tone: "text-slate-400 dark:text-slate-500" }
  if (len < 6) return { label: "KEY — WEAK", tone: "text-amber-400" }
  if (len < 10) return { label: "KEY — STABLE", tone: "text-blue-400" }
  return { label: "KEY — SECURE", tone: "text-green-400" }
}

// Subtle futuristic safe housing around the login panel: a thin ring with
// corner brackets and rivets. Kept restrained on purpose.
const FRAME_CORNERS = [
  "-top-2 -left-2 border-l-2 border-t-2 rounded-tl-lg",
  "-top-2 -right-2 border-r-2 border-t-2 rounded-tr-lg",
  "-bottom-2 -left-2 border-l-2 border-b-2 rounded-bl-lg",
  "-bottom-2 -right-2 border-r-2 border-b-2 rounded-br-lg",
] as const

function SafeFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative">
      <div className="absolute -inset-2 rounded-[2.5rem] border border-slate-300/40 dark:border-white/10" aria-hidden />
      <div
        className="absolute -inset-2 rounded-[2.5rem] border border-green-500/10 dark:border-green-400/10"
        style={{ animation: "cinematic-glow-pulse 7s ease-in-out infinite" }}
        aria-hidden
      />
      <div
        className="absolute inset-0 rounded-[2.25rem] bg-gradient-to-b from-slate-200/30 to-transparent dark:from-white/[0.03] dark:to-transparent"
        aria-hidden
      />
      {FRAME_CORNERS.map((corner, i) => (
        <div key={i} className={cn("absolute h-6 w-6 border-green-500/40 dark:border-green-400/40", corner)} aria-hidden />
      ))}
      <div className="absolute -top-2 left-1/2 h-1.5 w-1.5 -translate-x-1/2 rounded-full bg-slate-400/50 dark:bg-slate-500/60" aria-hidden />
      <div className="absolute -bottom-2 left-1/2 h-1.5 w-1.5 -translate-x-1/2 rounded-full bg-slate-400/50 dark:bg-slate-500/60" aria-hidden />
      <div className="relative">{children}</div>
    </div>
  )
}

/**
 * Only allow same-origin absolute paths. `next=/dashboard` is fine; anything
 * like `//evil.com`, `https://evil.com`, or a backslash trick is discarded so
 * the login redirect can never become an open redirect.
 */
function safeNextPath(raw: string | null): string | null {
  if (!raw || typeof window === "undefined") return null
  if (raw.length > 512) return null
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return null
  try {
    const url = new URL(raw, window.location.origin)
    if (url.origin !== window.location.origin) return null
    if (url.pathname === "/login") return null
    // Never bounce into internal assets or the API surface.
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/_next/")) return null
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return null
  }
}

/**
 * The proxy enforces the same rules server-side; this only prevents a pointless
 * bounce to a page the role cannot open (which would otherwise loop through
 * /login?next=... → /admin → /login...).
 */
function roleAllows(path: string, role?: string): boolean {
  const staff = role === "admin" || role === "volunteer"
  if (path === "/admin" || path.startsWith("/admin/")) return role === "admin"
  if (path === "/playbooks" || path.startsWith("/playbooks/")) return staff
  if (path === "/volunteer" || path.startsWith("/volunteer/")) return staff
  return true
}

function resolveDestination(next: string | null, role?: string): string {
  if (next && roleAllows(next, role)) return next
  return roleHome(role)
}

export default function LoginPage() {
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [showPassword, setShowPassword] = useState(false)
  const [phase, setPhase] = useState<Phase>("idle")
  const [isUnlocking, setIsUnlocking] = useState(false)
  const [shake, setShake] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expiredNotice, setExpiredNotice] = useState(false)
  const { user, isLoading, login } = useAuth()
  const { toast } = useToast()
  const router = useRouter()
  const prefersReducedMotion = useReducedMotion()

  const userRef = useRef(user)
  const submittingRef = useRef(false)
  const navigateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const shakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const nextPathRef = useRef<string | null>(null)

  // Read `?next=` / `?expired=1` on the client (avoids a useSearchParams
  // Suspense boundary and keeps the page statically renderable).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    nextPathRef.current = safeNextPath(params.get("next"))
    if (params.get("expired") === "1") setExpiredNotice(true)
  }, [])

  // Redirect away if the session is already valid. Wait for the server check so
  // a stale sessionStorage cache cannot bounce an expired user around.
  useEffect(() => {
    // A submit in progress (or just succeeded) owns the navigation: the context
    // sets `user` before this handler flips `phase`, so without this guard the
    // page would navigate instantly and skip the unlock animation.
    if (submittingRef.current) return
    if (phase !== "idle" || isLoading || !user) return
    router.replace(resolveDestination(nextPathRef.current, user.role))
  }, [user, isLoading, phase, router])

  useEffect(() => {
    userRef.current = user
  }, [user])

  const navigateByRole = useCallback(() => {
    router.push(resolveDestination(nextPathRef.current, userRef.current?.role))
  }, [router])

  // Plays the unlock animation once when login succeeds.
  useEffect(() => {
    if (phase !== "running") return
    const delay = prefersReducedMotion ? 250 : UNLOCK_DELAY
    const timer = setTimeout(() => {
      setIsUnlocking(true)
      setPhase("unlocking")
    }, delay)
    return () => clearTimeout(timer)
  }, [phase, prefersReducedMotion])

  // Navigate after NAVIGATE_DELAY. The timer must survive the phase change
  // from "running" → "unlocking" which would cancel it via effect cleanup.
  useEffect(() => {
    if (phase !== "running" || navigateTimerRef.current) return
    const delay = prefersReducedMotion ? 600 : NAVIGATE_DELAY
    navigateTimerRef.current = setTimeout(() => {
      navigateTimerRef.current = null
      navigateByRole()
    }, delay)
  }, [phase, navigateByRole, prefersReducedMotion])

  useEffect(() => {
    return () => {
      if (navigateTimerRef.current) clearTimeout(navigateTimerRef.current)
      if (shakeTimerRef.current) clearTimeout(shakeTimerRef.current)
    }
  }, [])

  const triggerError = (message: string) => {
    setError(message)
    setShake(true)
    if (shakeTimerRef.current) clearTimeout(shakeTimerRef.current)
    shakeTimerRef.current = setTimeout(() => setShake(false), 650)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    // Synchronous guard: React state updates are async, so two rapid submits
    // could both see phase === "idle" before the first re-render.
    if (submittingRef.current || phase !== "idle") return
    if (!username.trim() || !password) return

    submittingRef.current = true
    setError(null)
    setExpiredNotice(false)

    let succeeded = false
    try {
      const result = await login(username, password, { redirect: false })
      if (result.ok) {
        succeeded = true
        // Keep the navigation target in sync immediately; the effect that copies
        // context state into this ref may not have run by the time the unlock
        // animation finishes.
        userRef.current = result.user
        setIsUnlocking(false)
        setPhase("running")
        return
      }

      triggerError(result.error)
      toast({
        title: result.status === 429 ? "Access Temporarily Locked" : "Access Denied",
        description: result.error,
        variant: "destructive",
      })
    } catch {
      triggerError("An unexpected error occurred. Please try again.")
      toast({
        title: "System Error",
        description: "An unexpected error occurred. Please try again.",
        variant: "destructive",
      })
    } finally {
      // Stay locked after success: the phase change is async, so releasing the
      // guard here would leave a microtask window for a duplicate submit.
      if (!succeeded) submittingRef.current = false
    }
  }

  const status =
    phase === "running"
      ? { label: "AUTHENTICATING", tone: "text-amber-400" }
      : phase === "unlocking"
        ? { label: "ACCESS GRANTED", tone: "text-green-400" }
        : KEY_STATUS(password.length)

  const busy = phase !== "idle"

  return (
    <VaultBackground intensity="cinematic" className="flex min-h-screen flex-col items-center justify-center px-4 py-12 sm:py-16">
      {/* Living starfield */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden opacity-40 dark:opacity-80" aria-hidden>
        {STARFIELD.map((s) => (
          <span
            key={s.id}
            className="absolute rounded-full bg-slate-400/60 dark:bg-white"
            style={
              {
                left: `${s.left}%`,
                top: `${s.top}%`,
                width: s.size,
                height: s.size,
                "--star-opacity": s.opacity,
                "--drift-x": `${s.driftX}px`,
                "--drift-y": `${s.driftY}vh`,
                animation: `cinematic-star-drift ${s.duration}s linear ${s.delay}s infinite`,
              } as React.CSSProperties
            }
          />
        ))}
      </div>

      {/* Drifting aurora blobs */}
      <div
        className="absolute -top-1/4 left-1/2 h-[600px] w-[600px] rounded-full bg-green-500/5 blur-3xl dark:bg-green-400/8"
        style={{ animation: "cinematic-aurora 22s ease-in-out infinite" }}
        aria-hidden
      />
      <div
        className="absolute -bottom-1/3 left-1/3 h-[500px] w-[500px] rounded-full bg-blue-500/5 blur-3xl dark:bg-blue-400/8"
        style={{ animation: "cinematic-aurora 26s ease-in-out infinite reverse" }}
        aria-hidden
      />
      <div
        className="absolute right-1/4 top-1/3 h-[400px] w-[400px] rounded-full bg-purple-500/5 blur-3xl dark:bg-purple-400/6"
        style={{ animation: "cinematic-aurora 30s ease-in-out infinite" }}
        aria-hidden
      />

      {/* Sweeping scan line */}
      <div className="animate-cinematic-scan-sweep pointer-events-none absolute left-0 right-0 h-px bg-gradient-to-r from-transparent via-green-400/30 to-transparent dark:via-green-400/20" aria-hidden />

      {/* Film grain */}
      <div
        className="pointer-events-none absolute inset-0 opacity-[0.04] mix-blend-overlay"
        style={{
          backgroundImage: `url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='120' height='120'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2' stitchTiles='stitch'/></filter><rect width='100%25' height='100%25' filter='url(%23n)' opacity='0.6'/></svg>")`,
        }}
        aria-hidden
      />

      {/* Vignette */}
      <div
        className="pointer-events-none absolute inset-0"
        style={{ background: "radial-gradient(ellipse at center, transparent 62%, rgba(15,23,42,0.16) 100%)" }}
        aria-hidden
      />

      {/* Theme toggle */}
      <div className="absolute right-4 top-4 z-20">
        <ThemeToggle />
      </div>

      <div className="relative z-10 w-full max-w-md">
        <SafeFrame>
          <div className="overflow-hidden rounded-3xl border border-white/60 bg-white/75 shadow-[0_30px_90px_-30px_oklch(0.25_0.1_158/.5)] backdrop-blur-2xl dark:border-white/10 dark:bg-card/75 dark:shadow-[0_30px_90px_-30px_oklch(0.02_0.03_158/.9)]">
            {/* Header strip */}
            <div className="relative border-b border-slate-200/70 bg-gradient-to-b from-slate-50/80 to-transparent px-6 pb-6 pt-8 text-center sm:px-8 dark:border-white/5 dark:from-white/[0.03]">
              <div className="mb-6 flex justify-center animate-cinematic-scale-in">
                <RubiksSafe
                  isActive={password.length > 0 || isUnlocking}
                  passwordLength={password.length}
                  isUnlocking={isUnlocking}
                  className={cn(shake && "animate-cinematic-shake")}
                />
              </div>

              <div className="mb-2 flex items-center justify-center gap-2">
                <ShieldCheck className="h-4 w-4 text-green-600 dark:text-green-400" aria-hidden />
                <h1 className="text-2xl font-bold tracking-[0.18em] text-foreground sm:text-3xl">
                  THE VAULT
                </h1>
              </div>
              <p className="text-[11px] font-medium uppercase tracking-[0.34em] text-muted-foreground">
                Security Operations
              </p>
            </div>

            <div className={cn("px-6 pb-6 pt-6 sm:px-8 sm:pb-8", shake && "animate-cinematic-shake")}>
              {expiredNotice && !error && (
                <div
                  className="mb-4 flex items-start gap-2 rounded-xl border border-amber-300/60 bg-amber-50/80 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
                  role="status"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span>Your session expired. Sign in again to continue.</span>
                </div>
              )}

              {error && (
                <div
                  className="mb-4 flex items-start gap-2 rounded-xl border border-red-300/70 bg-red-50/80 px-3 py-2.5 text-xs text-red-800 dark:border-red-400/25 dark:bg-red-500/10 dark:text-red-200"
                  role="alert"
                  aria-live="assertive"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span>{error}</span>
                </div>
              )}

              <form onSubmit={handleSubmit} className="space-y-4" aria-busy={busy}>
                <div className="space-y-2">
                  <Label htmlFor="username" className="text-slate-700 dark:text-slate-300">
                    Username
                  </Label>
                  <div className="relative">
                    <User
                      className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400 dark:text-slate-500"
                      aria-hidden
                    />
                    <Input
                      id="username"
                      name="username"
                      type="text"
                      placeholder="Enter your username"
                      value={username}
                      onChange={(e) => {
                        setUsername(e.target.value)
                        if (error) setError(null)
                      }}
                      autoComplete="username"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      autoFocus
                      required
                      disabled={busy}
                      aria-invalid={!!error}
                      className="h-11 border-input bg-background pl-9 text-foreground placeholder:text-muted-foreground shadow-sm focus-visible:border-ring focus-visible:ring-ring/30 dark:bg-input/40"
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="password" className="text-slate-700 dark:text-slate-300">
                    Password
                  </Label>
                  <div className="relative">
                    <Lock
                      className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400 dark:text-slate-500"
                      aria-hidden
                    />
                    <Input
                      id="password"
                      name="password"
                      type={showPassword ? "text" : "password"}
                      placeholder="••••••••"
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value)
                        if (error) setError(null)
                      }}
                      autoComplete="current-password"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      required
                      disabled={busy}
                      aria-invalid={!!error}
                      className="h-11 border-input bg-background pl-9 pr-11 text-foreground placeholder:text-muted-foreground shadow-sm focus-visible:border-ring focus-visible:ring-ring/30 dark:bg-input/40"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((value) => !value)}
                      disabled={busy}
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      aria-pressed={showPassword}
                      className="absolute right-1 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 dark:hover:bg-white/5 dark:hover:text-slate-200"
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
                    </button>
                  </div>
                </div>

                <Button
                  type="submit"
                  className="h-11 w-full bg-green-600 font-semibold tracking-wide text-white shadow-lg shadow-green-600/20 transition-all hover:bg-green-700 hover:shadow-green-700/25 disabled:opacity-80 dark:bg-green-500 dark:hover:bg-green-600"
                  disabled={busy || !username.trim() || !password}
                >
                  {phase === "running" ? (
                    <span className="flex items-center gap-2">
                      <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" aria-hidden>
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" fill="none" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                      </svg>
                      Authenticating
                    </span>
                  ) : phase === "unlocking" ? (
                    "Opening Vault..."
                  ) : (
                    "Sign In"
                  )}
                </Button>
              </form>

              {/* Status line */}
              <div className="mt-5 flex items-center justify-between gap-3 border-t border-slate-200/70 pt-4 font-mono text-[10px] tracking-wider dark:border-white/5">
                <span className="text-slate-500 dark:text-slate-500">status</span>
                <span className={cn("transition-colors duration-300", status.tone)} aria-live="polite">
                  {status.label}
                </span>
              </div>

              <div className="mt-4 flex items-center justify-center gap-1.5 text-center text-xs text-slate-500 dark:text-slate-400">
                <ShieldCheck className="h-3.5 w-3.5 text-green-600 dark:text-green-400" aria-hidden />
                <span>Encrypted session · Accounts are created by administrators</span>
              </div>
            </div>
          </div>
        </SafeFrame>

        {/* Back to home */}
        <div className="mt-6 text-center">
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 text-sm text-slate-500 transition-colors hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
            Back to home
          </Link>
        </div>
      </div>

      {/* HUD — in normal flow so it never overlaps the card on short screens */}
      <div className="relative z-10 mt-8 hidden select-none font-mono text-[10px] tracking-[0.3em] text-slate-400 sm:block dark:text-slate-600">
        {"SECURITY OPERATIONS // CLEARANCE REQUIRED"}
      </div>
    </VaultBackground>
  )
}

function roleHome(role?: string): string {
  if (role === "admin") return "/admin"
  if (role === "volunteer") return "/volunteer/dashboard"
  return "/dashboard"
}
