import { vi } from "vitest"

// Signing asks the gate which passkeys are enrolled before the prompt. Tests that script the
// gate's answers in order would see that extra request, so they get this fixed answer instead;
// `enrolled-credentials.test.ts` and `passkey-get.test.ts` cover the real lookup.
export const ENROLLED_ID = [1, 2, 3] as const

vi.mock("@/lib/auth/enrolled-credentials", () => ({
  // eslint-disable-next-line @typescript-eslint/require-await -- same signature as the real lookup
  enrolledCredentials: async (): Promise<PublicKeyCredentialDescriptor[]> => [
    { type: "public-key", id: new Uint8Array(ENROLLED_ID).buffer },
  ],
}))

/** The ids a prompt was asked for, as byte lists, to compare with `[ENROLLED_ID]`. */
export function offeredIds(
  allowCredentials: readonly PublicKeyCredentialDescriptor[] | undefined
): number[][] | undefined {
  return allowCredentials?.map((c) => [...new Uint8Array(c.id as ArrayBuffer)])
}
