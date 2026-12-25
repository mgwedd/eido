// Synthetic fixtures for the Admin Inference page. Imported by tests only; never by app code
// (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
import { createHash } from "node:crypto"
import { validateGateInferenceRoutesRequest } from "@eido/schemas"
import type {
  GateInferenceCapabilities,
  GateInferenceRoutes,
  GateInferenceRoutesPrepared,
  InferenceVendor,
} from "@eido/schemas"
import type {
  InferenceHandlers,
  ReadyState,
} from "../../components/inference-body"
import { fromRoutes } from "../../lib/admin/inference"

export const capabilities: GateInferenceCapabilities = {
  remoteEligibleKinds: [
    "digest.summarize",
    "conversation.compact",
    "extraction.fields",
  ],
  vendors: ["anthropic", "openai", "gemini", "lumo"],
  protonMailVendors: ["lumo"],
  keys: [
    { vendor: "anthropic", set: true },
    { vendor: "openai", set: false },
    { vendor: "gemini", set: false },
    { vendor: "lumo", set: false },
  ],
  maxBuckets: 4,
  maxEscalationSteps: 2,
}

/** A list with a vendor bucket that escalates to Apple, an Apple bucket and a local one. */
export const routes: GateInferenceRoutes = {
  buckets: [
    {
      name: "Summaries",
      kinds: ["digest.summarize", "conversation.compact"],
      maxInputTokens: 8000,
      provider: {
        vendor: "anthropic",
        model: "claude-example-1",
        headroomProxy: true,
      },
      escalateTo: ["apple-on-device"],
    },
    {
      name: "Private asks",
      kinds: ["ask.plan", "ask.answer"],
      provider: "apple-on-device",
    },
    {
      name: "Extraction",
      kinds: ["extraction.fields"],
      provider: "local",
    },
  ],
}

export const emptyRoutes: GateInferenceRoutes = { buckets: [] }

/** The same capabilities with one vendor's key flag changed. */
export const withKey = (
  vendor: InferenceVendor,
  set: boolean
): GateInferenceCapabilities => ({
  ...capabilities,
  keys: capabilities.keys.map((key) =>
    key.vendor === vendor ? { vendor, set } : key
  ),
})

/**
 * Canonical JSON for the values these fixtures hold (strings, integers, booleans, arrays,
 * objects with plain ASCII keys): keys sorted, no spaces. Written here, apart from the app's
 * own canonicalizer, so the check on the page is compared with an independent one.
 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (typeof value === "object" && value !== null)
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, member]) => `${JSON.stringify(key)}:${canonical(member)}`)
      .join(",")}}`
  return JSON.stringify(value)
}

/** The list a prepare was sent. */
export function sentRoutes(body: unknown): GateInferenceRoutes {
  const sent = validateGateInferenceRoutesRequest(body)
  if (!sent.ok) throw new Error(sent.errors.join("; "))
  return sent.value.routes
}

const ID = "routes-1"
const NONCE = "R".repeat(43)

/** The gate's answer to prepare: the list back, its SHA-256 and the control challenge over it. */
export function routesPrepared(
  list: GateInferenceRoutes
): GateInferenceRoutesPrepared {
  const payloadHash = createHash("sha256").update(canonical(list)).digest("hex")
  const challenge = createHash("sha256")
    .update(
      JSON.stringify([
        "eido.control.v1",
        "policy.set",
        "inference-routes",
        ID,
        payloadHash,
        NONCE,
      ])
    )
    .digest("base64url")
  return {
    id: ID,
    purpose: "policy.set",
    target: "inference-routes",
    payloadHash,
    nonce: NONCE,
    challenge,
    routes: list,
  }
}

/** A loaded page for the body's state rows, with the list as saved and as edited the same. */
export function ready(overrides: Partial<ReadyState> = {}): ReadyState {
  const draft = fromRoutes(routes)
  return {
    status: "ready",
    capabilities,
    inForce: routes,
    saved: draft,
    draft,
    selected: null,
    editor: null,
    sign: { phase: "idle" },
    keys: { vendor: null, busy: false, notice: null },
    ...overrides,
  }
}

/** Handlers that do nothing: the state rows render a fixed state and click nothing. */
export const noHandlers: InferenceHandlers = {
  onRetry: () => undefined,
  onAdd: () => undefined,
  onSelect: () => undefined,
  onMove: () => undefined,
  onBack: () => undefined,
  onEditorChange: () => undefined,
  onApply: () => undefined,
  onDiscard: () => undefined,
  onDelete: () => undefined,
  onDiscardAll: () => undefined,
  onSign: () => undefined,
  onOpenKey: () => undefined,
  onCancelKey: () => undefined,
  onSignKey: () => Promise.resolve(),
  onRemoveKey: () => undefined,
}
