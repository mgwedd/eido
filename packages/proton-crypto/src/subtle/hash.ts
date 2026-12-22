/** SHA-256 of `data`; the SDK compares each block it downloads with it. */
export async function computeSHA256(
  data: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data))
}
