"use client"

import { useEffect } from "react"

import { withCoreRoleRefresh, withCoreSignIn } from "@/lib/auth/core-fetch"
import { goToUnlock } from "@/lib/auth/unlock"

/** The pages where nobody is signed in yet. */
const SIGNED_OUT = /^\/(unlock|enroll|recover)(\/|$)/

function toUnlock(): void {
  if (!SIGNED_OUT.test(window.location.pathname)) goToUnlock()
}

/**
 * Core wants a sign-in on every request (ADR 0010). This wraps `fetch` once, whichever page calls.
 * With Auth0 on, a call that core refuses as unauthenticated renews the role assertion cookie and
 * is sent again once. When there is none to renew, and with passkey sign-in, it goes to the unlock
 * page. Renders nothing.
 */
export function CoreRoleRefresh(): null {
  useEffect(() => {
    const original = window.fetch.bind(window)
    window.fetch =
      process.env["NEXT_PUBLIC_AUTH0_ENABLED"] === "true"
        ? withCoreRoleRefresh(original, toUnlock)
        : withCoreSignIn(original, toUnlock)
    return () => {
      window.fetch = original
    }
  }, [])
  return null
}
