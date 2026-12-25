import { enrolledCredentials } from "@/lib/auth/enrolled-credentials"

// The one module that may open the passkey prompt (ADR 0023). An ESLint rule and a test keep every
// other file from reaching the browser's credential store, so what asks for a passkey can be read
// in one place: whoever calls these.

/** Whether this browser can sign with a passkey, or make one. */
export function passkeysSupported(action: "get" | "create"): boolean {
  return (
    typeof PublicKeyCredential !== "undefined" &&
    typeof navigator.credentials?.[action] === "function"
  )
}

/** Asks for a passkey with exactly these options: for a sign-in, where the gate names the keys. */
export function getPasskey(
  options: CredentialRequestOptions
): Promise<Credential | null> {
  return navigator.credentials.get(options)
}

/**
 * Asks for a passkey for a gate-verified signature: offers only the enrolled ones, so a stale one
 * for the same site is never picked and then refused by the gate.
 */
export async function getEnrolledPasskey(
  options: CredentialRequestOptions
): Promise<Credential | null> {
  const publicKey = options.publicKey
  if (publicKey === undefined) return getPasskey(options)
  const allowCredentials =
    publicKey.allowCredentials ?? (await enrolledCredentials(options.signal))
  return getPasskey({
    ...options,
    publicKey: {
      ...publicKey,
      ...(allowCredentials === undefined ? {} : { allowCredentials }),
    },
  })
}

/** Makes a new passkey on this device. */
export function createPasskey(
  options: CredentialCreationOptions
): Promise<Credential | null> {
  return navigator.credentials.create(options)
}
