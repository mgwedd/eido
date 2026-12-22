const encoder = new TextEncoder()

/** Unpadded base64url, the encoding the gate expects for every binary field. */
export function toBase64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let binary = ""
  for (const byte of view) binary += String.fromCharCode(byte)
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
}

/**
 * The challenge the device signs to approve one intent: SHA-256 over the UTF-8 bytes of the
 * RFC 8785 canonical JSON array `[payloadHash, intentId, nonce]` (decided in #85). The gate
 * builds the same bytes in `approvalChallenge`; the shared vectors keep the two in step.
 * `JSON.stringify` of an array of strings is already RFC 8785 output: no whitespace, and
 * strings escaped the same way.
 */
export async function buildChallenge(parts: {
  payloadHash: string
  intentId: string
  nonce: string
}): Promise<Uint8Array> {
  const text = JSON.stringify([parts.payloadHash, parts.intentId, parts.nonce])
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(text))
  )
}

/**
 * The one challenge that approves a batch: SHA-256 over the canonical JSON array
 * `["eido.approval-batch.v1", [[payloadHash, intentId, nonce], ...]]`, items in the order shown.
 * The leading tag keeps a batch signature and a single-item signature from ever standing in for
 * each other. The gate builds the same bytes in `batchApprovalChallenge`.
 */
export async function buildBatchChallenge(
  items: readonly { payloadHash: string; intentId: string; nonce: string }[]
): Promise<Uint8Array> {
  const text = JSON.stringify([
    "eido.approval-batch.v1",
    items.map((item) => [item.payloadHash, item.intentId, item.nonce]),
  ])
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(text))
  )
}

/** "14ac 090f": the first eight hex characters of a payload hash, grouped 4+4. */
export function shortHash(hash: string): string {
  return `${hash.slice(0, 4)} ${hash.slice(4, 8)}`
}

/** Decodes unpadded base64url, the encoding the gate uses for challenges. */
export function fromBase64url(text: string): Uint8Array {
  const standard = text.replaceAll("-", "+").replaceAll("_", "/")
  const padded = standard.padEnd(Math.ceil(standard.length / 4) * 4, "=")
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0))
}

/** The passkeys the gate will accept, as the `allowCredentials` of a WebAuthn get; undefined when it names none. */
export function allowedCredentials(
  ids: readonly string[] | undefined
): PublicKeyCredentialDescriptor[] | undefined {
  if (ids === undefined || ids.length === 0) return undefined
  return ids.map((id) => ({
    type: "public-key",
    id: fromBase64url(id).buffer as ArrayBuffer,
  }))
}
