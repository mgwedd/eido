import { expect, it } from "vitest"
import * as gate from "./index"

it("exports only the intent API, audit, mail/file/inference/settings/assistant work clients, the ask deadline and the text checks core shares, web session verification, and the request trace", () => {
  expect(Object.keys(gate).sort()).toEqual([
    "ASK_TIMEOUT_MS",
    "GateRequestError",
    "GateUnavailableError",
    "RemoteInferenceError",
    "SESSION_COOKIE",
    "SESSION_COOKIE_PATH",
    "WEB_SESSION_COOKIE",
    "WEB_SESSION_COOKIE_PATH",
    "WEB_SESSION_TTL_MS",
    "clearGateSessionCookie",
    "clearWebSessionCookie",
    "containsAddress",
    "createAppleClient",
    "createAssistantWorkClient",
    "createAuditClient",
    "createFileClient",
    "createInferenceClient",
    "createIntentClient",
    "createMessagesClient",
    "createProtonDriveClient",
    "createProtonMailClient",
    "createSettingsClient",
    "createThingsClient",
    "currentTrace",
    "generateWebSessionKeyPair",
    "getWebSessionPublicKey",
    "normalizeText",
    "publicKeyFromRaw",
    "repeatsMaterial",
    "verifyWebSession",
    "webSessionCookie",
    "withTrace",
  ])
})
