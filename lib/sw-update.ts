export const SW_RELOAD_SESSION_KEY = "sw-update-reloaded"

export interface SwUpdateState {
  /** Whether a service worker already controlled the page when it loaded. */
  hadController: boolean
  /** Whether this tab session already reloaded for a service-worker update. */
  alreadyReloaded: boolean
}

/**
 * Reload only when a *new* service worker takes control of an already
 * controlled page. The first-ever claim (hadController=false) must not
 * reload, and the session flag prevents a reload loop if controllerchange
 * fires again.
 */
export function shouldReloadOnControllerChange(state: SwUpdateState): boolean {
  return state.hadController && !state.alreadyReloaded
}

export function hasReloadedThisSession(storage: Pick<Storage, "getItem"> | null): boolean {
  try {
    return storage?.getItem(SW_RELOAD_SESSION_KEY) === "1"
  } catch {
    return false
  }
}

export function markReloadedThisSession(storage: Pick<Storage, "setItem"> | null): void {
  try {
    storage?.setItem(SW_RELOAD_SESSION_KEY, "1")
  } catch {
    // Storage can throw in private browsing; the in-memory guard in the
    // caller still prevents a reload loop.
  }
}
