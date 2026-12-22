import type { InferenceVendor } from "./generated/types"

/**
 * The remote model vendors the gate may call (ADR 0012, decision 9), each with exactly one host.
 * This is the one list: the gate refuses a bucket that names a vendor not on it, the proxy calls
 * only these hosts, and `infra/host/egress.ts` puts each host on the gate user's pf allowlist.
 * The record is keyed by `InferenceVendor`, so adding a vendor to the schema without a host
 * here, or the reverse, fails to compile.
 */
export const INFERENCE_VENDOR_HOSTS: Readonly<Record<InferenceVendor, string>> =
  Object.freeze({
    anthropic: "api.anthropic.com",
    openai: "api.openai.com",
    gemini: "generativelanguage.googleapis.com",
    lumo: "lumo-api.proton.me",
  })
