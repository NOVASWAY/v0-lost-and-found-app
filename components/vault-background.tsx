"use client"

import type { ReactNode, CSSProperties } from "react"
import { cn } from "@/lib/utils"
import { useReducedMotion } from "@/hooks/use-reduced-motion"

type VaultBackgroundProps = {
  children: ReactNode
  className?: string
  intensity?: "soft" | "cinematic"
  showParticles?: boolean
}

// Deterministic PRNG: particles must render identically on the server and the
// client, otherwise React reports a hydration mismatch on every load.
function mulberry32(seed: number) {
  return () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const PARTICLE_STYLES = Array.from({ length: 12 }, (_, i) => {
  const rand = mulberry32(i * 2654435761 + 17)
  return {
    left: `${5 + rand() * 90}%`,
    top: `${5 + rand() * 90}%`,
    width: `${3 + rand() * 5}px`,
    height: `${3 + rand() * 5}px`,
    "--dx": `${-30 + rand() * 60}vw`,
    "--dy": `${-40 + rand() * 80}vh`,
    "--dur": `${12 + rand() * 10}s`,
  }
})

export function VaultBackground({
  children,
  className,
  intensity = "soft",
  showParticles = false,
}: VaultBackgroundProps) {
  const prefersReduced = useReducedMotion()

  return (
    <div className={cn("vault-bg", intensity === "cinematic" && "vault-bg--cinematic", className)}>
      {/* Ambient color wash */}
      <div className="vault-bg__wash" aria-hidden="true" />
      {/* Subtle grid */}
      <div className="vault-bg__grid" aria-hidden="true" />
      {/* Floating orbs */}
      {!prefersReduced && (
        <>
          <div className="vault-bg__orb vault-bg__orb--1" aria-hidden="true" />
          <div className="vault-bg__orb vault-bg__orb--2" aria-hidden="true" />
          <div className="vault-bg__orb vault-bg__orb--3" aria-hidden="true" />
        </>
      )}
      {/* Rotating rings */}
      {!prefersReduced && (
        <>
          <div className="vault-bg__ring vault-bg__ring--1" aria-hidden="true" />
          <div className="vault-bg__ring vault-bg__ring--2" aria-hidden="true" />
        </>
      )}
      {/* Film grain */}
      <div className="vault-bg__grain" aria-hidden="true" />
      {/* Optional particle field */}
      {showParticles && !prefersReduced && (
        <div className="vault-bg__particles" aria-hidden="true">
          {PARTICLE_STYLES.map((style, i) => (
            <div
              key={i}
              className="vault-bg__particle"
              style={style as CSSProperties}
              aria-hidden="true"
            />
          ))}
        </div>
      )}
      {/* Children are rendered without a positioned wrapper: pages place their
          own absolute decorations (starfields, HUDs, toggles) and those must
          resolve against the full-page container, not the content box. */}
      <div className="contents">{children}</div>
    </div>
  )
}