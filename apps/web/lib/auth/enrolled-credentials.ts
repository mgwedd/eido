import { validateGateCredentialStatus } from "@eido/schemas"
import { allowedCredentials } from "@/lib/approval/challenge"
import { tracedFetch } from "@/lib/traced-fetch"

const STATUS_URL = "/api/gate/passkey/status"

/**
 * The passkeys the gate would accept, from its credential status. Undefined when the gate
 * cannot be asked or names none; the prompt then falls back to every passkey the browser holds
 * for this site, and the gate still refuses a signature from one it does not know.
 */
export async function enrolledCredentials(
  signal?: AbortSignal
): Promise<PublicKeyCredentialDescriptor[] | undefined> {
  try {
    const response = await tracedFetch(STATUS_URL, {
      cache: "no-store",
      signal,
    })
    if (!response.ok) return undefined
    const parsed = validateGateCredentialStatus(await response.json())
    return parsed.ok
      ? allowedCredentials(parsed.value.allowCredentials)
      : undefined
  } catch {
    return undefined
  }
}
