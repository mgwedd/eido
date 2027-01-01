import { getListening, stopListeningRoute } from "./assistant/listening-routes"
import {
  closeAccessRoute,
  closeDropsRoute,
  completeAccessRoute,
  declineSuggestionRoute,
  getAccess,
  narrowRoute,
  prepareAccessRoute,
  switchedOnRoute,
} from "./access/routes"
import { getOutsideReaders } from "./access/outside-readers"
import type { DatabaseSync } from "node:sqlite"
import type { GateFileRoots, GatePendingIntentList } from "@eido/schemas"
import { adminRoute } from "./admin-routes"
import { apiError, NOT_FOUND } from "./http"
import type { GateRequest, Handler, Reply } from "./http"
import type { ExecutionResult } from "./executor"
import { controlStatusRoute } from "./control-status-route"
import { prepareEnrolmentCodeIssue } from "./enrolment"
import { checkedChain } from "./health/seen"
import { allowAttempt } from "./rate-limit"
import type { RateState } from "./rate-limit"
import { prepareSimpleFin, removeConnectorSecrets } from "./connector-secrets"
import { googleCallback } from "./google-connect"
import {
  completeFileRootsRoute,
  prepareFileRootsRoute,
} from "./file-root-routes"
import { approvedFileRoots } from "./files/file-roots"
import {
  dismissInferenceEnded,
  getInferenceCapabilities,
  listInferenceModels,
  setInferenceModel,
} from "./inference/models"
import {
  prepareVendorKey,
  removeVendorKey,
  setVendorKey,
} from "./inference/vendor-key"
import {
  completeMessagesConversationsRoute,
  getMessagesConversations,
  prepareMessagesConversationsRoute,
} from "./messages/routes"
import {
  askContactsRoute,
  checkSendingRoute,
  getMessagesSetup,
} from "./messages/setup"
import {
  listPushSubscriptions,
  removePushSubscription,
} from "./push-subscriptions"
import {
  completeSettingsToolsRoute,
  getSettingsTools,
  prepareSettingsToolsRoute,
} from "./settings-routes"
import {
  getWebSessionPublicKey,
  sessionExpiry,
  sessionToken,
  useElevation,
} from "./sessions"
import type { Clock, Elevations } from "./sessions"
import { NO_STORE, jsonBody } from "./phone/shared"
import {
  loginRoute,
  stepUpStatus,
  webSessionStatus,
  logoutRoute,
  credentialStatus,
  stepUpRoute,
  loginOptions,
} from "./phone/session"
import {
  recoverCancelRoute,
  recoverCancelPrepareRoute,
  deviceEnrolRoute,
  enrolRoute,
  enrolOptions,
  recoverStartRoute,
  recoverCompleteRoute,
  issueEnrolmentCodeRoute,
  recoverOptionsRoute,
} from "./phone/enrolment-recovery"
import {
  history,
  retry,
  resolve,
  prepare,
  decision,
  edit,
  discardDraft,
  tap,
} from "./phone/approvals"
import {
  alteredView,
  discardAlteredRoute,
  resendAltered,
} from "./phone/altered"
import { notRunList } from "./phone/not-run"
import { batchDecision, tapMany } from "./phone/batch"
import { undo, undoRun } from "./phone/undo"
import { backupStatusRoute, auditPage, passkeyList } from "./phone/pages"
import { namedPendingIntents } from "./phone/pending"
import { again } from "./phone/again"
import { lapsedIntents } from "./phone/lapsed"
import { expireAllLapsed, pendingCount } from "./intents"
import {
  repinPrepare,
  repinDecision,
  connectorSettings,
} from "./phone/connector-pinning"
import {
  preparePush,
  probePush,
  pushReceipts,
  registerApns,
  unregisterApns,
  pushReliabilityReport,
  registerPush,
} from "./phone/push"
import {
  bridgePinRoute,
  googlePrepareRoute,
  googleStartRoute,
  bridgeSecretRoute,
  NO_GOOGLE,
  simpleFinRoute,
  bridgeSecretPrepare,
  bridgePinPrepare,
} from "./phone/connector-secret-routes"
import {
  connectPrepareRoute,
  connectRoute,
} from "./phone/connector-enable-routes"
import {
  passkeyRevokePrepareRoute,
  passkeyRevokeRoute,
} from "./phone/passkey-revoke"
import {
  completePassRoute,
  getPass,
  passCheckRoute,
  passItemsRoute,
  preparePassRoute,
} from "./pass/routes"
import {
  completeDriveRoute,
  getDrive,
  lookDriveRoute,
  prepareDriveRoute,
} from "./proton-drive/routes"
import { findStandInsRoute, resetStandInsRoute } from "./stand-ins/routes"
import {
  completeUpdateRoute,
  lookForUpdateRoute,
  offerUpdateAgainRoute,
  prepareUpdateRoute,
  updateRoute,
  updateSeenRoute,
} from "./phone/update"
import { setupRoute } from "./phone/setup"
import {
  cleanDeleteRoute,
  cleanFindRoute,
  cleanRestoreRoute,
  cleanSaveRoute,
  cleanSavedRoute,
} from "./clean/routes"
import {
  sortIds,
  sortSenders,
  sortStatus,
  sortStop,
  sortUndo,
} from "./mail-sort/routes"
import type { PhoneState } from "./phone/types"
import {
  declineRoutineRoute,
  getRoutines,
  saveRoutinesRoute,
} from "./routines/routes"

// The phone listener (#85): what the PWA calls, through `tailscale serve`, to sign in with its
// passkey and to list, prepare, edit and decide approvals. It answers only the Host headers it
// is given (421 otherwise) and only below its base path. Every route outside the table below is
// 404 before any session check, so the control socket's routes (policy; #78) and the data
// plane's routes do not exist here, signed in or not. Revoking a passkey here (#1229) is a signed
// control change, and never revokes the last passkey: that stays on the control socket. The stack admin routes (`/admin/*`,
// #659) relay the stack supervisor; see admin-routes.ts. App updates (`/update/*`, ADR 0029) are offered and
// installed by the supervisor, and only for the owner's signature. Issuing an enrolment code from the
// web app (`/admin/enrolment-codes`, #660) is a signed control change. The one
// exception is the allowed-folder list (`GET /file-roots`, #574), served beside the signed
// ceremony that changes it; file reads (`POST /files`) stay on the data plane. Credential
// status, login and enrolment need no session: enrolment needs a single-use code the owner
// issued on the Mac instead (#202). Every other route needs the session cookie (401 without
// it); each route's tier (RouteTier below) says what more it needs: an `elevated` route answers
// 403 step_up_required without a step-up in the last five minutes (#643). Every POST must be application/json (415 otherwise): a browser sends that cross-origin
// only after a CORS preflight, which the gate never answers. No response is cacheable.

export type { PhoneState } from "./phone/types"

export type PhoneRoute = {
  method: "GET" | "POST"
  /** Below the base path; `:id` is one path segment, an intent id. */
  path: string
  tier: RouteTier
}

/**
 * What a route needs (ADR 0009). `public`: nothing. `session`: the passkey session. `elevated`:
 * a step-up within the last ELEVATION_TTL_MS. `signed`: the session, plus a per-action passkey
 * assertion over the payload hash that the route itself verifies (ADR 0005); elevation never
 * replaces it. A new route picks one of these; there is no other check, but for the login item,
 * which asks for a step-up to turn it on and not to turn it off. What only takes something away is
 * a session route (ADR 0023), except revoking a passkey: that could lock the owner out.
 */
export type RouteTier = "public" | "session" | "elevated" | "signed"

/** Every route the phone listener serves. */
export const PHONE_ROUTES = [
  { method: "GET", path: "/passkey/status", tier: "public" },
  { method: "POST", path: "/auth/login/options", tier: "public" },
  { method: "POST", path: "/auth/login", tier: "public" },
  { method: "GET", path: "/auth/jwt-key", tier: "public" },
  { method: "GET", path: "/auth/web-session", tier: "public" },
  { method: "POST", path: "/auth/logout", tier: "public" },
  { method: "POST", path: "/auth/step-up/options", tier: "session" },
  { method: "POST", path: "/auth/step-up", tier: "session" },
  { method: "GET", path: "/auth/step-up", tier: "session" },
  { method: "POST", path: "/passkey/enroll/options", tier: "public" },
  { method: "POST", path: "/passkey/enroll", tier: "public" },
  { method: "POST", path: "/device/enroll", tier: "public" },
  { method: "POST", path: "/passkey/recover/start", tier: "public" },
  { method: "POST", path: "/passkey/recover/options", tier: "public" },
  { method: "POST", path: "/passkey/recover/complete", tier: "public" },
  { method: "POST", path: "/passkey/recover/cancel/prepare", tier: "session" },
  { method: "POST", path: "/passkey/recover/cancel", tier: "signed" },
  { method: "GET", path: "/approvals", tier: "session" },
  { method: "GET", path: "/audit", tier: "session" },
  { method: "GET", path: "/audit/chain", tier: "session" },
  { method: "GET", path: "/audit/control", tier: "session" },
  { method: "GET", path: "/connector-settings", tier: "session" },
  { method: "GET", path: "/backup/status", tier: "session" },
  { method: "POST", path: "/connector-settings/:id/repin", tier: "session" },
  {
    method: "POST",
    path: "/connector-settings/:id/repin/decision",
    tier: "signed",
  },
  { method: "GET", path: "/passkeys", tier: "session" },
  { method: "POST", path: "/passkeys/revoke/prepare", tier: "session" },
  { method: "POST", path: "/passkeys/revoke", tier: "signed" },
  { method: "GET", path: "/approvals/:id/history", tier: "session" },
  { method: "POST", path: "/approvals/:id/nonce", tier: "session" },
  // Before "/approvals/:id/decision", which would otherwise read "batch" as an intent id.
  { method: "POST", path: "/approvals/batch/decision", tier: "signed" },
  { method: "POST", path: "/approvals/:id/decision", tier: "signed" },
  { method: "POST", path: "/approvals/:id/edit", tier: "session" },
  // A tap approves only what `confirmFor` says a tap is enough for; anything else is refused.
  { method: "POST", path: "/intents/:id/tap", tier: "session" },
  { method: "POST", path: "/intents/tap", tier: "session" },
  // Only proposes: what it answers with is approved through the routes above.
  { method: "POST", path: "/approvals/:id/again", tier: "session" },
  { method: "POST", path: "/executions/:id/undo", tier: "session" },
  { method: "POST", path: "/executions/undo", tier: "session" },
  { method: "POST", path: "/executions/:id/retry", tier: "session" },
  { method: "POST", path: "/executions/:id/resolve", tier: "session" },
  { method: "GET", path: "/executions/not-run", tier: "session" },
  // A write stopped because it was altered after its approval (ADR 0024). `resend` only proposes:
  // what it answers with is signed through "/approvals/:id/decision".
  { method: "GET", path: "/executions/:id/altered", tier: "session" },
  { method: "POST", path: "/executions/:id/altered/resend", tier: "session" },
  { method: "POST", path: "/executions/:id/altered/discard", tier: "session" },
  { method: "POST", path: "/executions/:id/discard-draft", tier: "session" },
  { method: "GET", path: "/mail/sort", tier: "session" },
  { method: "GET", path: "/mail/sort/:id", tier: "session" },
  { method: "GET", path: "/mail/sort/:id/senders", tier: "session" },
  { method: "POST", path: "/mail/sort/:id/stop", tier: "session" },
  { method: "POST", path: "/mail/sort/:id/undo", tier: "session" },
  { method: "GET", path: "/push/key", tier: "session" },
  { method: "GET", path: "/push/subscriptions", tier: "session" },
  { method: "POST", path: "/push/prepare", tier: "session" },
  { method: "POST", path: "/push/apns", tier: "session" },
  // Before "/push/:id/remove", which would otherwise read "apns" as a subscription id.
  { method: "POST", path: "/push/apns/remove", tier: "session" },
  { method: "POST", path: "/push/subscriptions", tier: "signed" },
  { method: "POST", path: "/push/:id/remove", tier: "session" },
  { method: "POST", path: "/push/probe", tier: "session" },
  { method: "POST", path: "/push/receipts", tier: "session" },
  { method: "GET", path: "/push/reliability", tier: "session" },
  { method: "GET", path: "/file-roots", tier: "session" },
  { method: "POST", path: "/file-roots/prepare", tier: "session" },
  { method: "POST", path: "/file-roots/complete", tier: "signed" },
  { method: "GET", path: "/inference/capabilities", tier: "session" },
  { method: "POST", path: "/inference/models", tier: "session" },
  { method: "POST", path: "/inference/model", tier: "session" },
  { method: "POST", path: "/inference/ended/dismiss", tier: "session" },
  { method: "POST", path: "/inference/keys/prepare", tier: "session" },
  { method: "POST", path: "/inference/keys/set", tier: "signed" },
  { method: "POST", path: "/inference/keys/remove", tier: "session" },
  { method: "GET", path: "/messages/conversations", tier: "session" },
  { method: "POST", path: "/messages/conversations/prepare", tier: "session" },
  { method: "POST", path: "/messages/conversations/complete", tier: "signed" },
  { method: "GET", path: "/messages/setup", tier: "session" },
  { method: "POST", path: "/messages/setup/contacts", tier: "session" },
  { method: "POST", path: "/messages/setup/sending", tier: "session" },
  { method: "GET", path: "/permissions/tools", tier: "session" },
  { method: "POST", path: "/permissions/tools/prepare", tier: "session" },
  { method: "POST", path: "/permissions/tools/complete", tier: "signed" },
  { method: "GET", path: "/access", tier: "session" },
  { method: "GET", path: "/access/outside", tier: "session" },
  { method: "POST", path: "/access/prepare", tier: "session" },
  { method: "POST", path: "/access/prepare/tools", tier: "session" },
  { method: "POST", path: "/access/complete", tier: "signed" },
  { method: "POST", path: "/access/close", tier: "session" },
  { method: "POST", path: "/access/close/drops", tier: "session" },
  { method: "POST", path: "/access/suggestions/decline", tier: "session" },
  { method: "GET", path: "/assistant/listening", tier: "session" },
  // Ending what an assistant hears only takes access away.
  { method: "POST", path: "/assistant/listening/stop", tier: "session" },
  { method: "POST", path: "/control/narrow", tier: "session" },
  // A routine opens nothing, so "/routines/save" takes the session alone (ADR 0028).
  { method: "GET", path: "/routines", tier: "session" },
  { method: "POST", path: "/routines/save", tier: "session" },
  { method: "POST", path: "/routines/suggestions/decline", tier: "session" },
  { method: "POST", path: "/stand-ins/find", tier: "session" },
  { method: "POST", path: "/stand-ins/reset", tier: "session" },
  { method: "GET", path: "/pass", tier: "session" },
  { method: "POST", path: "/pass/prepare", tier: "session" },
  { method: "POST", path: "/pass/complete", tier: "signed" },
  { method: "POST", path: "/pass/items", tier: "elevated" },
  { method: "POST", path: "/pass/check", tier: "elevated" },
  { method: "GET", path: "/proton-drive", tier: "session" },
  { method: "POST", path: "/proton-drive/prepare", tier: "session" },
  { method: "POST", path: "/proton-drive/complete", tier: "signed" },
  { method: "POST", path: "/proton-drive/look", tier: "elevated" },
  { method: "GET", path: "/setup", tier: "session" },
  { method: "POST", path: "/setup/records", tier: "session" },
  { method: "POST", path: "/setup/settings", tier: "elevated" },
  { method: "POST", path: "/setup/repairs", tier: "elevated" },
  { method: "POST", path: "/clean/find", tier: "session" },
  { method: "GET", path: "/clean/saved", tier: "session" },
  { method: "POST", path: "/clean/save", tier: "session" },
  { method: "POST", path: "/clean/delete", tier: "session" },
  { method: "POST", path: "/clean/restore", tier: "session" },
  { method: "GET", path: "/admin/stack", tier: "session" },
  { method: "POST", path: "/admin/stack/start", tier: "elevated" },
  { method: "POST", path: "/admin/stack/stop", tier: "session" },
  { method: "POST", path: "/admin/stack/restart", tier: "elevated" },
  { method: "GET", path: "/admin/models", tier: "session" },
  { method: "POST", path: "/admin/models/:id/use", tier: "elevated" },
  { method: "POST", path: "/admin/models/:id/fetch", tier: "elevated" },
  { method: "GET", path: "/admin/login-item", tier: "session" },
  // Turning it off closes something; turning it on asks for a step-up in admin-routes.ts.
  { method: "POST", path: "/admin/login-item", tier: "session" },
  { method: "GET", path: "/update", tier: "session" },
  { method: "POST", path: "/update/look", tier: "session" },
  { method: "POST", path: "/update/again", tier: "session" },
  { method: "POST", path: "/update/seen", tier: "session" },
  { method: "POST", path: "/update/prepare", tier: "session" },
  { method: "POST", path: "/update/complete", tier: "signed" },
  { method: "POST", path: "/admin/enrolment-codes/prepare", tier: "session" },
  { method: "POST", path: "/admin/enrolment-codes", tier: "signed" },
  { method: "POST", path: "/admin/secrets/bridge/prepare", tier: "session" },
  { method: "POST", path: "/admin/secrets/bridge", tier: "signed" },
  {
    method: "POST",
    path: "/admin/secrets/bridge-pin/prepare",
    tier: "session",
  },
  { method: "POST", path: "/admin/secrets/bridge-pin", tier: "signed" },
  { method: "POST", path: "/admin/secrets/simplefin/prepare", tier: "session" },
  { method: "POST", path: "/admin/secrets/simplefin", tier: "signed" },
  { method: "POST", path: "/admin/connectors/:id/remove", tier: "session" },
  {
    method: "POST",
    path: "/admin/connectors/:id/connect/prepare",
    tier: "session",
  },
  { method: "POST", path: "/admin/connectors/:id/connect", tier: "signed" },
  { method: "POST", path: "/admin/connectors/google/prepare", tier: "session" },
  { method: "POST", path: "/admin/connectors/google/start", tier: "signed" },
  // Google's redirect after consent: the single-use state it carries is the credential (#662).
  { method: "GET", path: "/connect/google/callback", tier: "public" },
] as const satisfies readonly PhoneRoute[]

type RoutePath = (typeof PHONE_ROUTES)[number]["path"]

type Matched = { route: (typeof PHONE_ROUTES)[number]; id: string }

/** The route a method and path (below the base path) name, with the `:id` segment decoded. */
export function matchRoute(method: string, path: string): Matched | undefined {
  const segments = path.split("/")
  for (const route of PHONE_ROUTES) {
    if (route.method !== method) continue
    const pattern = route.path.split("/")
    if (pattern.length !== segments.length) continue
    let id = ""
    const matches = pattern.every((part, index) => {
      const segment = segments[index] ?? ""
      if (part !== ":id") return part === segment
      if (segment === "") return false
      try {
        id = decodeURIComponent(segment)
      } catch {
        return false
      }
      return true
    })
    if (matches) return { route, id }
  }
  return undefined
}

/** The path below `basePath`, or undefined when the request is outside it. */
export function routePath(
  pathname: string,
  basePath: string
): string | undefined {
  if (basePath === "") return pathname
  if (pathname === basePath) return "/"
  return pathname.startsWith(`${basePath}/`)
    ? pathname.slice(basePath.length)
    : undefined
}

function route(
  state: PhoneState,
  request: GateRequest,
  matched: Matched,
  now: Clock,
  elevations: Elevations,
  execute?: (id: string) => Promise<ExecutionResult>,
  executeUndo?: (id: string) => Promise<ExecutionResult>,
  replyMs?: number
): Reply | Promise<Reply> {
  const path: RoutePath = matched.route.path
  switch (path) {
    case "/passkey/status":
      return credentialStatus(state, request, now)
    case "/auth/login/options":
      return loginOptions(state, now)
    case "/auth/login":
      return loginRoute(state, request, now)
    case "/auth/jwt-key":
      return {
        status: 200,
        body: { publicKey: getWebSessionPublicKey(state.db) },
      }
    case "/auth/web-session":
      return webSessionStatus(state, request, now)
    case "/auth/logout":
      return logoutRoute(state, request, elevations)
    case "/auth/step-up/options":
      return loginOptions(state, now)
    case "/auth/step-up":
      return request.method === "GET"
        ? stepUpStatus(state, request, elevations, now)
        : stepUpRoute(state, request, elevations, now)
    case "/passkey/enroll/options":
      return enrolOptions(state, request, now)
    case "/passkey/enroll":
      return enrolRoute(state, request, now)
    case "/device/enroll":
      return deviceEnrolRoute(state, request, now)
    case "/passkey/recover/start":
      return recoverStartRoute(state, request, now)
    case "/passkey/recover/options":
      return recoverOptionsRoute(state, request, now)
    case "/passkey/recover/complete":
      return recoverCompleteRoute(state, request, now)
    case "/passkey/recover/cancel/prepare":
      return recoverCancelPrepareRoute(state, now)
    case "/passkey/recover/cancel":
      return recoverCancelRoute(state, request, now)
    case "/approvals": {
      const at = now().getTime()
      expireAllLapsed(state.db, at)
      const list: GatePendingIntentList = {
        intents: namedPendingIntents(state.db),
        lapsed: lapsedIntents(state.db, at),
        total: pendingCount(state.db),
      }
      return { status: 200, body: list }
    }
    case "/audit":
      return auditPage(state, request)
    case "/audit/chain":
      return { status: 200, body: checkedChain(state.db, state.seen) }
    case "/audit/control":
      return controlStatusRoute(state.db)
    case "/connector-settings":
      return connectorSettings(state, now)
    case "/backup/status":
      return backupStatusRoute(state, now)
    case "/connector-settings/:id/repin":
      return repinPrepare(state, request, matched.id)
    case "/connector-settings/:id/repin/decision":
      return repinDecision(state, request, matched.id)
    case "/passkeys":
      return passkeyList(state, request, now)
    case "/passkeys/revoke/prepare":
      return passkeyRevokePrepareRoute(state, request)
    case "/passkeys/revoke":
      return passkeyRevokeRoute(state, request, elevations, now)
    case "/approvals/:id/history":
      return history(state, matched.id)
    case "/approvals/:id/nonce":
      return prepare(state, matched.id, now)
    case "/approvals/batch/decision":
      return batchDecision(state, request, now, execute, replyMs)
    case "/approvals/:id/decision":
      return decision(state, request, matched.id, now, execute, replyMs)
    case "/approvals/:id/edit":
      return edit(state, request, matched.id, now)
    case "/intents/:id/tap":
      return tap(state, request, matched.id, now, execute)
    case "/intents/tap":
      return tapMany(state, request, now, execute, replyMs)
    case "/approvals/:id/again":
      return again(state, request, matched.id, now)
    case "/executions/undo":
      return undoRun(state, request, executeUndo, replyMs)
    case "/executions/:id/undo":
      return undo(state, request, matched.id, executeUndo, replyMs)
    case "/executions/:id/retry":
      return retry(state, request, matched.id, execute, replyMs)
    case "/executions/:id/resolve":
      return resolve(state, request, matched.id)
    case "/executions/:id/discard-draft":
      return discardDraft(state, request, matched.id)
    // Clearing an inbox. Undo needs no new passkey, as for a change to a to-do: it only puts back
    // what the signed batch moved.
    case "/mail/sort":
      return sortIds(state.mailSorts)
    case "/mail/sort/:id":
      return sortStatus(state.mailSorts, matched.id)
    case "/mail/sort/:id/senders":
      return sortSenders(state.mailSorts, request, matched.id)
    case "/mail/sort/:id/stop":
      return sortStop(state.mailSorts, request, matched.id)
    case "/mail/sort/:id/undo":
      return sortUndo(state.mailSorts, request, matched.id)
    case "/executions/not-run":
      return notRunList(state, now)
    case "/executions/:id/altered":
      return alteredView(state, matched.id)
    case "/executions/:id/altered/resend":
      return resendAltered(state, request, matched.id, now)
    case "/executions/:id/altered/discard":
      return discardAlteredRoute(state, request, matched.id)
    case "/push/key":
      return state.push === undefined
        ? apiError(503, "unavailable", "push is not configured")
        : state.push
            .publicKey()
            .then((publicKey) => ({ status: 200, body: { publicKey } }))
    case "/push/subscriptions":
      return request.method === "GET"
        ? {
            status: 200,
            body: { subscriptions: listPushSubscriptions(state.db) },
          }
        : registerPush(state, request)
    case "/push/prepare":
      return preparePush(state, request)
    case "/push/apns":
      return registerApns(state, request, now)
    case "/push/apns/remove":
      return unregisterApns(state, request, now)
    case "/push/probe":
      return probePush(state)
    case "/push/receipts":
      return pushReceipts(state, request, () => now().getTime())
    case "/push/reliability":
      return pushReliabilityReport(state)
    case "/admin/enrolment-codes/prepare":
      return { status: 200, body: prepareEnrolmentCodeIssue(state.db) }
    case "/admin/enrolment-codes":
      return issueEnrolmentCodeRoute(state, request, now)
    case "/admin/secrets/bridge/prepare":
      return bridgeSecretPrepare(state, request)
    case "/admin/secrets/bridge":
      return bridgeSecretRoute(state, request, now)
    case "/admin/secrets/bridge-pin/prepare":
      return bridgePinPrepare(state, request)
    case "/admin/secrets/bridge-pin":
      return bridgePinRoute(state, request)
    case "/admin/secrets/simplefin/prepare":
      return prepareSimpleFin(state)
    case "/admin/secrets/simplefin":
      return simpleFinRoute(state, request, now)
    case "/admin/connectors/:id/remove":
      return removeConnectorSecrets(state, matched.id)
    case "/admin/connectors/:id/connect/prepare":
      return connectPrepareRoute(state, matched.id)
    case "/admin/connectors/:id/connect":
      return connectRoute(state, request, matched.id, now)
    case "/admin/connectors/google/prepare":
      return googlePrepareRoute(state, request)
    case "/admin/connectors/google/start":
      return googleStartRoute(state, request, now)
    case "/connect/google/callback":
      return state.google === undefined
        ? NO_GOOGLE()
        : googleCallback(state.google, request.query, () => now().getTime())
    case "/push/:id/remove":
      removePushSubscription(state.db, matched.id)
      return { status: 200, body: { id: matched.id } }
    case "/file-roots": {
      const roots: GateFileRoots = approvedFileRoots(state.db) ?? { roots: [] }
      return { status: 200, body: roots }
    }
    // Allowed folders (#574): the control socket's signed policy.set ceremony. The phone sends
    // only `{id, path, trashDir}` per root; the gate's own helper captures the canonical path and
    // identity, and only a fresh owner passkey assertion over them stores the roots.
    case "/file-roots/prepare":
      return prepareFileRootsRoute(request, state)
    case "/file-roots/complete":
      return completeFileRootsRoute(request, state)
    // Which model of each provider answers (ADR 0012). What it may read is in the access rules.
    case "/inference/capabilities":
      return getInferenceCapabilities(state)
    case "/inference/models":
      return listInferenceModels(request, state)
    case "/inference/model":
      return setInferenceModel(request, state)
    case "/inference/ended/dismiss":
      return dismissInferenceEnded(state)
    // The settings toolkit's limits (#1163, ADR 0015): the same signed policy.set ceremony, with
    // the whole table as the payload; the data plane serves core the approved table.
    case "/permissions/tools":
      return getSettingsTools(state.db)
    case "/permissions/tools/prepare":
      return prepareSettingsToolsRoute(request, state)
    case "/permissions/tools/complete":
      return completeSettingsToolsRoute(request, state)
    // Who gets what (ADR 0023). Opening is the signed policy.set ceremony over the whole rules;
    // closing, here and on the other signed settings, needs the session only.
    case "/access":
      return getAccess(state, now)
    case "/access/outside":
      return getOutsideReaders(state, now())
    case "/access/prepare":
      return prepareAccessRoute(request, state)
    case "/access/prepare/tools":
      return switchedOnRoute(request, state)
    case "/access/complete":
      return completeAccessRoute(request, state, now)
    case "/access/close":
      return closeAccessRoute(request, state, now)
    case "/access/close/drops":
      return closeDropsRoute(request, state)
    case "/access/suggestions/decline":
      return declineSuggestionRoute(request, state, now)
    // The emails whose replies a remote assistant hears (ADR 0026).
    case "/assistant/listening":
      return getListening(state, now)
    case "/assistant/listening/stop":
      return stopListeningRoute(request, state, now)
    case "/control/narrow":
      return narrowRoute(request, state)
    case "/routines":
      return getRoutines(state)
    case "/routines/save":
      return saveRoutinesRoute(request, state)
    case "/routines/suggestions/decline":
      return declineRoutineRoute(request, state)
    // Who is hidden behind each stand-in (ADR 0025), and starting over.
    case "/stand-ins/find":
      return findStandInsRoute(request, state)
    case "/stand-ins/reset":
      return resetStandInsRoute(state)
    // The owner's password manager (ADR 0021): the signed list of vendor keys read from it and its access token.
    // Listing titles and testing a read reach Proton, so both ask for a fresh passkey step-up.
    case "/pass":
      return getPass(state)
    case "/pass/prepare":
      return preparePassRoute(request, state)
    case "/pass/complete":
      return completePassRoute(request, state)
    case "/pass/items":
      return passItemsRoute(state)
    case "/pass/check":
      return passCheckRoute(state)
    case "/proton-drive":
      return getDrive(state)
    case "/proton-drive/prepare":
      return prepareDriveRoute(request, state)
    case "/proton-drive/complete":
      return completeDriveRoute(request, state)
    case "/proton-drive/look":
      return lookDriveRoute(request, state)
    // Vendor API keys (#1075, ADR 0012): the control listener's handlers, shared. The key is in
    // the request body only; it goes to the vault and is never returned or logged.
    case "/inference/keys/prepare":
      return prepareVendorKey(request, state)
    case "/inference/keys/set":
      return setVendorKey(request, state)
    case "/inference/keys/remove":
      return removeVendorKey(request, state)
    // The Messages allowlist (#1147, ADR 0017 decision 5): the conversation list from the reader,
    // and the same signed policy.set ceremony with the whole list as the payload.
    case "/messages/conversations":
      return getMessagesConversations(state)
    case "/messages/conversations/prepare":
      return prepareMessagesConversationsRoute(request, state)
    case "/messages/conversations/complete":
      return completeMessagesConversationsRoute(request, state)
    case "/setup":
    case "/setup/records":
    case "/setup/settings":
    case "/setup/repairs":
      return setupRoute(state, path, request)
    // What texts need on the Mac; the POSTs only make macOS ask the owner for a permission.
    case "/messages/setup":
      return getMessagesSetup(state)
    case "/messages/setup/contacts":
      return askContactsRoute(request, state)
    case "/messages/setup/sending":
      return checkSendingRoute(request, state)
    // The text cleaner: finds a text's private details, and keeps the way back on this Mac.
    case "/clean/find":
      return cleanFindRoute(request, state)
    case "/clean/saved":
      return cleanSavedRoute(state)
    case "/clean/save":
      return cleanSaveRoute(request, state)
    case "/clean/delete":
      return cleanDeleteRoute(request, state)
    case "/clean/restore":
      return cleanRestoreRoute(request, state)
    case "/admin/stack":
    case "/admin/stack/start":
    case "/admin/stack/stop":
    case "/admin/stack/restart":
    case "/admin/models":
    case "/admin/models/:id/use":
    case "/admin/models/:id/fetch":
    case "/admin/login-item":
      return adminRoute(
        state.supervisor,
        path,
        matched.id,
        request,
        jsonBody,
        () =>
          tierRefusal(
            "elevated",
            path,
            state.db,
            elevations,
            sessionToken(request.headers.cookie),
            now
          )
      )
    // App updates (ADR 0029): the supervisor's offer, and one signature that installs it.
    case "/update":
      return updateRoute(state)
    case "/update/look":
      return lookForUpdateRoute(state)
    case "/update/again":
      return offerUpdateAgainRoute(state)
    case "/update/seen":
      return updateSeenRoute(state)
    case "/update/prepare":
      return prepareUpdateRoute(state, request, now)
    case "/update/complete":
      return completeUpdateRoute(state, request, now)
  }
}

export type PhoneOptions = {
  gate: () => PhoneState
  /** Every Host header answered; anything else gets 421. */
  allowedHosts: readonly string[]
  basePath: string
  now: Clock
  execute?: (id: string) => Promise<ExecutionResult>
  undo?: (id: string) => Promise<ExecutionResult>
  /** How long a batch's or a sort's reply waits for it; REPLY_WAIT_MS unless a test shortens it. */
  batchReplyMs?: number
}

const SIGN_IN_AGAIN = apiError(
  401,
  "unauthenticated",
  "sign in with your passkey"
)

/** Thrown by a body whose sender's session ended before the last of it came. */
class SessionEnded extends Error {}

/**
 * The reply that refuses a request for want of its route's tier, or undefined when the request
 * may go on. `signed` routes need the session here and verify their own assertion.
 */
export function tierRefusal(
  tier: RouteTier,
  path: string,
  db: DatabaseSync,
  elevations: Elevations,
  token: string | undefined,
  now: Clock
): Reply | undefined {
  if (tier === "public") return undefined
  if (sessionExpiry(db, token, now) === undefined) return SIGN_IN_AGAIN
  if (tier === "elevated" && !useElevation(db, elevations, token, path, now)) {
    return apiError(403, "step_up_required", "confirm with your passkey")
  }
  return undefined
}

/** The phone listener's handler. */
/** The public routes that insert a row or take a credential per call, and so get an attempt limit. */
const RATE_LIMITED_PUBLIC: ReadonlySet<RoutePath> = new Set<RoutePath>([
  "/auth/login/options",
  "/auth/login",
  "/passkey/enroll/options",
  "/passkey/enroll",
  "/device/enroll",
  "/passkey/recover/start",
  "/passkey/recover/options",
  "/passkey/recover/complete",
])
export const PUBLIC_ATTEMPT_LIMIT = 30
export const PUBLIC_ATTEMPT_WINDOW_MS = 60_000

export function phoneHandler(options: PhoneOptions): Handler {
  const attempts: RateState = new Map()
  // In memory only, so a gate restart ends every step-up.
  const elevations: Elevations = new Map()
  const allowedHosts = new Set(options.allowedHosts.map((h) => h.toLowerCase()))
  const answer = async (request: GateRequest): Promise<Reply> => {
    const host = request.headers.host?.toLowerCase()
    if (host === undefined || !allowedHosts.has(host)) {
      return apiError(421, "misdirected_request", "host not served")
    }
    const local = routePath(request.path, options.basePath)
    const matched =
      local === undefined ? undefined : matchRoute(request.method, local)
    if (matched === undefined) return NOT_FOUND
    if (
      request.method === "POST" &&
      !/^application\/json\s*(;|$)/i.test(request.headers.contentType ?? "")
    ) {
      return apiError(
        415,
        "unsupported_media_type",
        "content-type must be application/json"
      )
    }
    if (
      matched.route.tier === "public" &&
      RATE_LIMITED_PUBLIC.has(matched.route.path) &&
      !allowAttempt(
        attempts,
        matched.route.path,
        options.now().getTime(),
        PUBLIC_ATTEMPT_LIMIT,
        PUBLIC_ATTEMPT_WINDOW_MS
      )
    ) {
      return apiError(429, "busy", "too many attempts; try again shortly")
    }
    const state = options.gate()
    const { tier } = matched.route
    const token = sessionToken(request.headers.cookie)
    const refusal = tierRefusal(
      tier,
      matched.route.path,
      state.db,
      elevations,
      token,
      options.now
    )
    if (refusal !== undefined) return refusal
    // A body can take its time to arrive, so the session is looked at again once it is here.
    const body: GateRequest["body"] = async (limit) => {
      const read = await request.body(limit)
      if (
        tier !== "public" &&
        sessionExpiry(state.db, token, options.now) === undefined
      ) {
        throw new SessionEnded()
      }
      return read
    }
    try {
      return await route(
        state,
        { ...request, body },
        matched,
        options.now,
        elevations,
        options.execute,
        options.undo,
        options.batchReplyMs
      )
    } catch (error) {
      if (error instanceof SessionEnded) return SIGN_IN_AGAIN
      throw error
    }
  }
  return async (request) => {
    const reply = await answer(request)
    return { ...reply, headers: { ...reply.headers, ...NO_STORE } }
  }
}
