import { INFERENCE_VENDOR_HOSTS } from "@eido/schemas"
import type { GateInferenceRemoteRequest, InferenceVendor } from "@eido/schemas"

// The wire formats of the vendors the gate may call (ADR 0012, decision 6). One adapter
// per vendor builds the request (URL, key header, body) and reads the reply. The host comes from
// `INFERENCE_VENDOR_HOSTS`, the one list `infra/host/egress.ts` also reads, so a request can
// only name a host the pf allowlist opens.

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
}

/** The reply token cap when the request names none; the schema allows up to 8192. */
export const DEFAULT_MAX_TOKENS = 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

/**
 * The system text, with the JSON Schema the reply must follow appended as an instruction. The
 * vendors' own structured-output features differ in the schemas they accept; an instruction is
 * the same on all of them, and core parses the reply with its own schema either way.
 */
function systemText(request: GateInferenceRemoteRequest): string {
  if (request.jsonSchema === undefined) return request.system
  const instruction = `Reply with one JSON value that follows this JSON Schema and nothing else:\n${JSON.stringify(request.jsonSchema)}`
  return request.system === ""
    ? instruction
    : `${request.system}\n\n${instruction}`
}

/**
 * Every string that goes into a vendor body as prose: the system text (with the schema
 * instruction) and each message. The gate checks these before compression and accepts a text
 * Headroom hands back only when it is a piece of one of them.
 */
export function outgoingTexts(request: GateInferenceRemoteRequest): string[] {
  const system = systemText(request)
  return [
    ...(system === "" ? [] : [system]),
    ...request.messages.map((message) => message.content),
  ]
}

function anthropicRequest(
  model: string,
  request: GateInferenceRemoteRequest,
  key: string
): VendorRequest {
  const system = systemText(request)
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
      max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      ...(system === "" ? {} : { system }),
      messages: request.messages,
    }),
  }
}

function openaiRequest(
  model: string,
  request: GateInferenceRemoteRequest,
  key: string
): VendorRequest {
  const system = systemText(request)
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
      max_completion_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: [
        ...(system === "" ? [] : [{ role: "system", content: system }]),
        ...request.messages,
      ],
    }),
  }
}

function geminiRequest(
  model: string,
  request: GateInferenceRemoteRequest,
  key: string
): VendorRequest {
  const system = systemText(request)
  return {
    vendor: "gemini",
    host: INFERENCE_VENDOR_HOSTS.gemini,
    path: `/v1beta/models/${model}:generateContent`,
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": key,
    },
    body: JSON.stringify({
      ...(system === ""
        ? {}
        : { systemInstruction: { parts: [{ text: system }] } }),
      contents: request.messages.map((message) => ({
        role: message.role === "assistant" ? "model" : "user",
        parts: [{ text: message.content }],
      })),
      generationConfig: {
        maxOutputTokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      },
    }),
  }
}

/**
 * Lumo's API is a Chat Completions dialect: it takes `max_tokens`, not `max_completion_tokens`.
 * `json_object` holds the reply to JSON; the schema itself goes in the system text, as for every
 * vendor. TLS protects the request on its way. Proton's servers read it, as they do any plain API
 * call: the client-side encryption of Proton's own Lumo apps is not part of this API.
 */
function lumoRequest(
  model: string,
  request: GateInferenceRemoteRequest,
  key: string
): VendorRequest {
  const system = systemText(request)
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
      max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      ...(request.jsonSchema === undefined
        ? {}
        : { response_format: { type: "json_object" } }),
      messages: [
        ...(system === "" ? [] : [{ role: "system", content: system }]),
        ...request.messages,
      ],
    }),
  }
}

/** Builds the request for `vendor`. The model name is already limited to a safe path segment. */
export function vendorRequest(
  vendor: InferenceVendor,
  model: string,
  request: GateInferenceRemoteRequest,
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
  return { text: parts.join(""), inputTokens, outputTokens }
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
  return { text, inputTokens, outputTokens }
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
  return { text: texts.join(""), inputTokens, outputTokens }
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
