import { validateGateConnectorConnectRequest } from "@eido/schemas"
import type { GateControlPrepared } from "@eido/schemas"
import { APPLE_CONNECTOR } from "../apple/apple-routes"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { checkConnector } from "../connector-connect"
import {
  controlApprovalChallenge,
  prepareControlApproval,
  withControlApproval,
} from "../control-approvals"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import type { Clock } from "../sessions"
import { THINGS_CONNECTOR } from "../things/things-routes"
import { jsonBody, invalid } from "./shared"
import type { PhoneState } from "./types"

// Connect from the Admin page for a connector that takes no credential (#1248): what
// `pnpm --filter @eido/gate connect things|apple-eventkit` does over the control socket, behind
// the owner's passkey. The passkey signs a payload naming the action and the connector; once it
// verifies, the gate pins the connector from its reviewed manifest if it was never pinned, turns
// it on, runs its health probe and reports health (checkConnector, the same path the CLI takes).
// A connector disabled for manifest drift stays off: only a re-reviewed pin clears that.

/** The connectors that connect here: the CLI's NO_CREDENTIAL list (connect.ts). */
const NO_CREDENTIAL: readonly string[] = [THINGS_CONNECTOR, APPLE_CONNECTOR]

const target = (connector: string) => `connector_enable:${connector}`
const payload = (connector: string) => ({
  action: "connector.enable",
  connector,
})

const NOT_HERE = () =>
  apiError(
    404,
    "not_found",
    "only Things and Apple Calendar & Reminders connect from here"
  )

/** POST /admin/connectors/{name}/connect/prepare: the ceremony the passkey signs. */
export function connectPrepareRoute(state: PhoneState, name: string): Reply {
  if (!NO_CREDENTIAL.includes(name)) return NOT_HERE()
  const prepared = prepareControlApproval(
    state.db,
    "policy.set",
    target(name),
    payload(name)
  )
  const body: GateControlPrepared = {
    ...prepared,
    purpose: "policy.set",
    challenge: controlApprovalChallenge(prepared),
  }
  return { status: 200, body }
}

/** POST /admin/connectors/{name}/connect: consumes the signed ceremony, then checks the connector. */
export async function connectRoute(
  state: PhoneState,
  request: GateRequest,
  name: string,
  now: Clock
): Promise<Reply> {
  if (!NO_CREDENTIAL.includes(name)) return NOT_HERE()
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateConnectorConnectRequest(body.value)
  if (!checked.ok) return invalid("a connector connect request", checked.errors)
  try {
    withControlApproval(
      state.db,
      "policy.set",
      target(name),
      payloadHash(payload(name)),
      { config: state.webAuthn, request: checked.value.approval },
      () => ({
        result: undefined,
        auditSeq: append(state.db, {
          actor: "owner",
          action: "connector.enable",
          target: name,
          detailHash: payloadHash({ outcome: "approved" }),
        }).seq,
      })
    )
  } catch {
    return apiError(
      403,
      "verification_failed",
      "the passkey signature was refused"
    )
  }
  return checkConnector(
    state.db,
    name,
    state.probes,
    () => now().getTime(),
    state.reviewedManifest
  )
}
