// Synthetic fixtures for the AI models outside eido. Imported by tests only; never by app code
// (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
import type { GateInferenceCapabilities, InferenceVendor } from "@eido/schemas"

type Provider = GateInferenceCapabilities["providers"][number]
type Ended = GateInferenceCapabilities["ended"][number]

/** Anthropic is set up, OpenAI has a key and no model yet, the other two have nothing. */
export const capabilities: GateInferenceCapabilities = {
  providers: [
    { vendor: "anthropic", key: true, model: "example-large-1" },
    { vendor: "openai", key: true },
    { vendor: "gemini", key: false },
    { vendor: "lumo", key: false },
  ],
  ended: [],
}

/** The same with one provider as given. */
export const withProvider = (
  vendor: InferenceVendor,
  provider: Omit<Provider, "vendor">
): GateInferenceCapabilities => ({
  ...capabilities,
  providers: capabilities.providers.map((one) =>
    one.vendor === vendor ? { vendor, ...provider } : one
  ),
})

/** Two of the owner's routes from before the access rules. */
export const planning: Ended = {
  name: "Planning",
  to: ["openai", "anthropic"],
  mail: false,
}
export const mailSummaries: Ended = {
  name: "Mail summaries",
  to: ["lumo"],
  mail: true,
}

/** What Anthropic lists for the key. */
export const modelNames = ["example-large-1", "example-small-1"]
