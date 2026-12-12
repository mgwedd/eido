import { enrolledCredentials } from "@/lib/auth/enrolled-credentials"

/**
 * `navigator.credentials.get` for a gate-verified signature: offers only the enrolled passkeys,
 * so a stale one for the same site is never picked and then refused by the gate.
 */
export async function getEnrolledPasskey(
  options: CredentialRequestOptions
): Promise<Credential | null> {
  const publicKey = options.publicKey
  if (publicKey === undefined) return navigator.credentials.get(options)
  const allowCredentials =
    publicKey.allowCredentials ?? (await enrolledCredentials(options.signal))
  return navigator.credentials.get({
    ...options,
    publicKey: {
      ...publicKey,
      ...(allowCredentials === undefined ? {} : { allowCredentials }),
    },
  })
}
