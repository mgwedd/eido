import { clearUserCaches } from "@/lib/clear-user-caches"
import { tracedFetch } from "@/lib/traced-fetch"
import { leaveUnsaved } from "@/lib/unsaved-work"

/** Written on signing out, so that the other tabs hear of it. It holds only when. */
const SIGNED_OUT_KEY = "eido-signed-out"

/** Leaves nothing of the session in this tab, and never stops to ask: that was before. */
function leave(): void {
  leaveUnsaved()
  clearUserCaches()
  // A full page load, which also drops what the page holds in memory. Auth0 has a session of its
  // own to end.
  const signedOut =
    process.env["NEXT_PUBLIC_AUTH0_ENABLED"] === "true"
      ? "/auth/logout"
      : "/unlock"
  window.location.href = signedOut
}

/**
 * Ends the gate's session, which clears both of its cookies, then leaves, here and in the other
 * tabs. Whoever calls it has asked about what is not saved (`useSignOut`).
 */
export async function performSignOut(): Promise<void> {
  leaveUnsaved()
  try {
    // The gate takes no POST that is not JSON.
    await tracedFetch("/api/gate/auth/logout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: "{}",
    })
  } catch {
    // Without the gate this browser still forgets what it kept.
  }
  try {
    window.localStorage.setItem(SIGNED_OUT_KEY, new Date().toISOString())
  } catch {
    // Blocked storage: another tab hears of it at its next read.
  }
  leave()
}

/** Follows a sign-out in another tab. Returns what stops it. */
export function followSignOut(): () => void {
  const onStorage = ({ key, newValue }: StorageEvent) => {
    if (key !== SIGNED_OUT_KEY || newValue === null) return
    // Beside the chat there is nothing of the owner's on the page, but maybe a recovery key that is
    // shown only once.
    if (window.location.pathname === "/") leave()
    else clearUserCaches()
  }
  window.addEventListener("storage", onStorage)
  return () => window.removeEventListener("storage", onStorage)
}
