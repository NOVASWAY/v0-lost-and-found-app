import { describe, expect, it } from "vitest"

import {
  SW_RELOAD_SESSION_KEY,
  hasReloadedThisSession,
  markReloadedThisSession,
  shouldReloadOnControllerChange,
} from "../../lib/sw-update"

describe("shouldReloadOnControllerChange", () => {
  it("reloads when a new service worker takes control of a controlled page", () => {
    expect(shouldReloadOnControllerChange({ hadController: true, alreadyReloaded: false })).toBe(true)
  })

  it("does not reload on the first-ever service worker claim", () => {
    expect(shouldReloadOnControllerChange({ hadController: false, alreadyReloaded: false })).toBe(false)
  })

  it("does not reload twice in one session", () => {
    expect(shouldReloadOnControllerChange({ hadController: true, alreadyReloaded: true })).toBe(false)
  })
})

describe("session reload flag", () => {
  it("round-trips through storage", () => {
    const data = new Map<string, string>()
    const storage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
    }
    expect(hasReloadedThisSession(storage)).toBe(false)
    markReloadedThisSession(storage)
    expect(data.get(SW_RELOAD_SESSION_KEY)).toBe("1")
    expect(hasReloadedThisSession(storage)).toBe(true)
  })

  it("tolerates missing or throwing storage", () => {
    expect(hasReloadedThisSession(null)).toBe(false)
    expect(() => markReloadedThisSession(null)).not.toThrow()
    const throwing = {
      getItem: () => {
        throw new Error("denied")
      },
      setItem: () => {
        throw new Error("denied")
      },
    }
    expect(hasReloadedThisSession(throwing)).toBe(false)
    expect(() => markReloadedThisSession(throwing)).not.toThrow()
  })
})
