"use client"

import { useEffect } from "react"

import {
  hasReloadedThisSession,
  markReloadedThisSession,
  shouldReloadOnControllerChange,
} from "@/lib/sw-update"

/**
 * The PWA service worker activates new deployments immediately
 * (skipWaiting + clientsClaim) and purges the old precache, which orphans
 * any long-lived tab/PWA still running the previous bundle: its chunk
 * requests 404 and buttons appear dead because hydration never happens.
 * Reloading once when a new worker takes control lands the tab on the
 * current deployment. Mounted for the app's lifetime from the root layout.
 */
export function SwUpdateReloader() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return

    const hadController = navigator.serviceWorker.controller !== null
    let reloaded = hasReloadedThisSession(safeSessionStorage())

    const onControllerChange = () => {
      if (reloaded || !shouldReloadOnControllerChange({ hadController, alreadyReloaded: reloaded })) return
      reloaded = true
      markReloadedThisSession(safeSessionStorage())
      window.location.reload()
    }

    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange)
    return () => navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange)
  }, [])

  return null
}

function safeSessionStorage(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}
