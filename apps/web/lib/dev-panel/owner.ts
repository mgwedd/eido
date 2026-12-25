import type { NextRequest } from "next/server"

import { AllowListError, roleFor } from "@/lib/auth/roles"
import {
  loadWebSessionPublicKey,
  verifyWebSessionToken,
  WEB_SESSION_COOKIE,
  webSessionRuns,
} from "@/lib/auth/web-session"
import { auth0, isAuth0Enabled } from "@/lib/auth0"

/**
 * Whether `request` carries the owner's session, checked again in the handler on top of the
 * proxy: the gate-signed web session cookie in passkey mode, the Auth0 session and allow-list
 * otherwise. A misconfigured allow-list counts as no.
 */
export async function isOwnerRequest(request: NextRequest): Promise<boolean> {
  if (!isAuth0Enabled()) {
    const token = request.cookies.get(WEB_SESSION_COOKIE)?.value
    if (!token) return false
    const verified = verifyWebSessionToken(
      token,
      await loadWebSessionPublicKey()
    )
    // The panel is there to look at a gate that is down, so only its no counts.
    return (
      verified.ok &&
      verified.payload.role === "owner" &&
      (await webSessionRuns(token)) !== false
    )
  }
  if (auth0 === null) return false
  const session = await auth0.getSession(request)
  if (!session) return false
  try {
    return roleFor(session.user) === "owner"
  } catch (error) {
    if (error instanceof AllowListError) return false
    throw error
  }
}
