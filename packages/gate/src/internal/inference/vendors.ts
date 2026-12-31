import { INFERENCE_VENDOR_HOSTS } from "@eido/schemas"
import type { InferenceVendor } from "@eido/schemas"

// The wire formats of the vendors the gate may call (ADR 0012, decision 6). One adapter
// per vendor builds the request (URL, key header, body) and reads the reply. The host comes from
// `INFERENCE_VENDOR_HOSTS`, the one list `infra/host/egress.ts` also reads, so a request can
// only name a host the pf allowlist opens.

/** What one call carries, whoever answers it. */
export type VendorPrompt = {
  system: string
  prompt: string
  /** The most tokens the reply may have. */
  maxTokens: number
}

/** A vendor request, ready to send: nothing in it is logged or audited except by hash. */
export type VendorRequest = {
  vendor: InferenceVendor
  /** The vendor's host and the path, which Headroom serves under the same path. */
  host: string
  path: string
  /** Includes the key header. Never logged. */
  headers: Readonly<Record<string, string>>
  body: string
}

/**
 * What a vendor reply holds that the gate returns: the text and the vendor's token counts. A
 * count the vendor does not report is undefined, never a guess.
 */
export type VendorReply = {
  text: string
  inputTokens: number | undefined
  outputTokens: number | undefined
  /** It stopped at the most tokens a reply may have. */
  cutShort: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

function anthropicRequest(
  model: string,
  { system, prompt, maxTokens }: VendorPrompt,
  key: string
): VendorRequest {
  return {
    vendor: "anthropic",
    host: INFERENCE_VENDOR_HOSTS.anthropic,
    path: "/v1/messages",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: prompt }],
    }),
  }
}

function openaiRequest(
  model: string,
  { system, prompt, maxTokens }: VendorPrompt,
  key: string
): VendorRequest {
  return {
    vendor: "openai",
    host: INFERENCE_VENDOR_HOSTS.openai,
    path: "/v1/chat/completions",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model,
      max_completion_tokens: maxTokens,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
    }),
  }
}

function geminiRequest(
  model: string,
  { system, prompt, maxTokens }: VendorPrompt,
  key: string
): VendorRequest {
  return {
    vendor: "gemini",
    host: INFERENCE_VENDOR_HOSTS.gemini,
    path: `/v1beta/models/${model}:generateContent`,
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": key,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: maxTokens },
    }),
  }
}

/**
 * Lumo's API is a Chat Completions dialect: it takes `max_tokens`, not `max_completion_tokens`.
 * TLS protects the request on its way. Proton's servers read it, as they do any plain API
 * call: the client-side encryption of Proton's own Lumo apps is not part of this API.
 */
function lumoRequest(
  model: string,
  { system, prompt, maxTokens }: VendorPrompt,
  key: string
): VendorRequest {
  return {
    vendor: "lumo",
    host: INFERENCE_VENDOR_HOSTS.lumo,
    path: "/v1/chat/completions",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
    }),
  }
}

/** Builds the request for `vendor`. The model name is already limited to a safe path segment. */
export function vendorRequest(
  vendor: InferenceVendor,
  model: string,
  request: VendorPrompt,
  key: string
): VendorRequest {
  switch (vendor) {
    case "anthropic":
      return anthropicRequest(model, request, key)
    case "openai":
      return openaiRequest(model, request, key)
    case "gemini":
      return geminiRequest(model, request, key)
    case "lumo":
      return lumoRequest(model, request, key)
  }
}

function anthropicReply(
  body: Record<string, unknown>
): VendorReply | undefined {
  const content = body["content"]
  const usage = body["usage"]
  if (!Array.isArray(content) || !isRecord(usage)) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) return undefined
    if (block["type"] === "text" && typeof block["text"] === "string")
      parts.push(block["text"])
  }
  const inputTokens = count(usage["input_tokens"])
  const outputTokens = count(usage["output_tokens"])
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  return {
    text: parts.join(""),
    inputTokens,
    outputTokens,
    cutShort: body["stop_reason"] === "max_tokens",
  }
}

function openaiReply(body: Record<string, unknown>): VendorReply | undefined {
  const choices = body["choices"]
  const usage = body["usage"]
  if (!Array.isArray(choices) || !isRecord(usage)) return undefined
  const first: unknown = choices[0]
  if (!isRecord(first) || !isRecord(first["message"])) return undefined
  const text = first["message"]["content"]
  const inputTokens = count(usage["prompt_tokens"])
  const outputTokens = count(usage["completion_tokens"])
  if (
    typeof text !== "string" ||
    inputTokens === undefined ||
    outputTokens === undefined
  )
    return undefined
  return {
    text,
    inputTokens,
    outputTokens,
    cutShort: first["finish_reason"] === "length",
  }
}

function geminiReply(body: Record<string, unknown>): VendorReply | undefined {
  const candidates = body["candidates"]
  const usage = body["usageMetadata"]
  if (!Array.isArray(candidates) || !isRecord(usage)) return undefined
  const first: unknown = candidates[0]
  if (!isRecord(first) || !isRecord(first["content"])) return undefined
  const parts = first["content"]["parts"]
  if (!Array.isArray(parts)) return undefined
  const texts: string[] = []
  for (const part of parts) {
    if (!isRecord(part)) return undefined
    if (typeof part["text"] === "string") texts.push(part["text"])
  }
  const inputTokens = count(usage["promptTokenCount"])
  // Gemini omits the candidate count when the reply is empty.
  const outputTokens = count(usage["candidatesTokenCount"] ?? 0)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  return {
    text: texts.join(""),
    inputTokens,
    outputTokens,
    cutShort: first["finishReason"] === "MAX_TOKENS",
  }
}

/** Proton's API guide does not document usage counts, so a reply without them is still a reply. */
function lumoReply(body: Record<string, unknown>): VendorReply | undefined {
  const choices = body["choices"]
  if (!Array.isArray(choices)) return undefined
  const first: unknown = choices[0]
  if (!isRecord(first) || !isRecord(first["message"])) return undefined
  const text = first["message"]["content"]
  if (typeof text !== "string") return undefined
  const usage = isRecord(body["usage"]) ? body["usage"] : {}
  return {
    text,
    inputTokens: count(usage["prompt_tokens"]),
    outputTokens: count(usage["completion_tokens"]),
    cutShort: first["finish_reason"] === "length",
  }
}

/** Reads the vendor's reply body; undefined when it does not have the vendor's shape. */
export function parseVendorReply(
  vendor: InferenceVendor,
  body: unknown
): VendorReply | undefined {
  if (!isRecord(body)) return undefined
  switch (vendor) {
    case "anthropic":
      return anthropicReply(body)
    case "openai":
      return openaiReply(body)
    case "gemini":
      return geminiReply(body)
    case "lumo":
      return lumoReply(body)
  }
}

/** Where each vendor lists the models a key may use. The request carries the key and nothing else. */
export function modelsRequest(
  vendor: InferenceVendor,
  key: string
): Pick<VendorRequest, "host" | "path" | "headers"> {
  const host = INFERENCE_VENDOR_HOSTS[vendor]
  switch (vendor) {
    case "anthropic":
      return {
        host,
        path: "/v1/models?limit=1000",
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      }
    case "gemini":
      return {
        host,
        path: "/v1beta/models?pageSize=1000",
        headers: { "x-goog-api-key": key },
      }
    case "openai":
    case "lumo":
      return {
        host,
        path: "/v1/models",
        headers: { authorization: `Bearer ${key}` },
      }
  }
}

/** The model names in a vendor's list, as a request names them; undefined for another shape. */
export function parseModels(
  vendor: InferenceVendor,
  body: unknown
): string[] | undefined {
  if (!isRecord(body)) return undefined
  const list = body[vendor === "gemini" ? "models" : "data"]
  if (!Array.isArray(list)) return undefined
  const names = list.flatMap((entry: unknown) => {
    const name = isRecord(entry)
      ? entry[vendor === "gemini" ? "name" : "id"]
      : undefined
    return typeof name === "string" ? [name.replace(/^models\//, "")] : []
  })
  return [...new Set(names)].sort()
}
