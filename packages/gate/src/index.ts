// Public entry point of the gate: the intent API, audit and Proton mail clients the data plane uses to reach the gate
// process over its data-plane socket (ADR 0003). Everything else in the package is internal
// and runs only inside the gate process (src/main.ts).
import type {
  GateAuditRecordRequest,
  GateAuditRecordResult,
  GateIntentHistory,
  GateIntentState,
  GateIntentStatus,
  GatePendingIntentList,
  GateProposeResult,
  GateTier,
  Intent,
} from "@eido/schemas"

export {
  GateRequestError,
  GateUnavailableError,
  createAuditClient,
  createIntentClient,
  createFileClient,
  createHealthClient,
  createProtonDriveClient,
  createProtonMailClient,
  createThingsClient,
  createMessagesClient,
  createAppleClient,
  createSettingsClient,
} from "./internal/client"
export type {
  AuditClient,
  IntentClient,
  FileClient,
  HealthClient,
  ProtonDriveClient,
  IntentClientOptions,
  IntentProposal,
  ProtonMailClient,
  ThingsClient,
  MessagesClient,
  AppleClient,
  SettingsClient,
} from "./internal/client"
export { createAssistantWorkClient } from "./internal/work-client"
export type {
  AssistantWorkAccess,
  AssistantWorkAnswer,
  AssistantWorkClient,
  AssistantWorkJob,
} from "./internal/work-client"
export {
  RemoteInferenceError,
  createInferenceClient,
} from "./internal/inference/client"
export type { InferenceClient } from "./internal/inference/client"
// The mail address detector the gate applies to what crosses to the remote assistant; core uses
// it before it answers (ADR 0018).
export { containsAddress, normalizeText } from "./internal/address"
// The hash core names a setting by, so that a proposal says which one it was made from.
export { payloadHash } from "./internal/canonical"
// How long the gate waits for core's answer to a remote question; core stops its work by then.
export { ASK_TIMEOUT_MS } from "./internal/assistant/answers"
// The stack supervisor checks an update's signature itself, with the gate's own check (ADR 0025).
export { verifyControlAssertion } from "./internal/control-assertion"
export type {
  ControlAssertionFailure,
  ControlAssertionResult,
  ControlCredential,
} from "./internal/control-assertion"
// Lists what has no date the party may see last and in no order; core orders what it leaves out by it.
export { datedFirst } from "./internal/assistant/shown"
// The trace id the data plane carries per request; the clients above send it as `x-eido-trace`.
export { currentTrace, withTrace } from "./internal/trace"

export type IntentKind = Intent["kind"]
export type ProposeResult = GateProposeResult
export type IntentStatus = GateIntentStatus
export type IntentHistoryEntry = GateIntentHistory["entries"][number]
export type PendingIntentSummary = GatePendingIntentList["intents"][number]
export type IntentState = GateIntentState
export type Tier = GateTier
export type AuditRecordRequest = GateAuditRecordRequest
export type AuditRecordResult = GateAuditRecordResult

export {
  verifyWebSession,
  webSessionCookie,
  clearWebSessionCookie,
  clearGateSessionCookie,
  publicKeyFromRaw,
  getWebSessionPublicKey,
  generateWebSessionKeyPair,
  SESSION_COOKIE,
  SESSION_COOKIE_PATH,
  WEB_SESSION_COOKIE,
  WEB_SESSION_COOKIE_PATH,
  WEB_SESSION_TTL_MS,
} from "./internal/sessions"
export type {
  WebSessionClaims,
  WebSessionKeyPair,
  WebSessionPayload,
  WebSessionRole,
  WebSessionVerificationRefusal,
  WebSessionVerificationResult,
} from "./internal/sessions"
