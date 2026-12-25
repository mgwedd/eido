/**
 * The refusal codes the gate's read egress proxy answers with (`{"reason": "..."}`,
 * packages/gate/src/internal/egress.ts and connector-health.ts), each with a one-line hint. The
 * audit row keeps only a hash of the reason, so the panel finds the code where core repeats it:
 * a connector's `lastError` and core's own log lines.
 */
export const EGRESS_HINTS = {
  connector_unknown:
    "The connector is not pinned in the gate. Connect it in Connections; the gate pins its reviewed manifest when it does.",
  connector_disabled:
    "The gate turned the connector off, usually after its manifest changed. Approve the change in Connections.",
  connector_open:
    "The gate stopped reads after repeated failures. It retries on its own after the backoff.",
  connector_backoff:
    "The connector is backing off after a failure. The next read waits for the retry time.",
  credential_missing:
    "The gate holds no credential for this connector. Connect it in Connections.",
  credential_invalid:
    "The stored credential is unusable. Reconnect the connector in Connections.",
  grant_revoked:
    "The provider refused the stored grant. Reconnect the connector to grant access again.",
  token_refresh_failed:
    "The gate could not refresh the access token. Check the network, then reconnect if it persists.",
  control_state_unverified:
    "The gate's control checkpoint does not verify, so nothing is routed. See Gate control above.",
  global_host_denied: "The target host is not on the gate's egress allowlist.",
  connector_host_denied:
    "The target host is not in the connector's pinned manifest. After a manifest change, approve it in Connections.",
  connector_route_denied:
    "The method or path is outside the hosts the pinned manifest allows.",
  operation_route_denied:
    "No read operation in the pinned manifest matches this request.",
  write_operation_denied:
    "The request matches a write operation; the egress proxy serves reads only.",
  daily_limit:
    "The connector's daily request limit is spent. It resets tomorrow.",
  invalid_target: "Core sent a target URL the gate does not accept.",
  invalid_path: "Core sent a target path the gate does not accept.",
  invalid_request: "Core's request to the egress proxy was malformed.",
  get_body_denied: "Core sent a body with a GET request; the gate refuses it.",
  body_limit: "The upstream answer was larger than the gate allows.",
  redirect_denied:
    "The upstream answered with a redirect; the gate does not follow them.",
  credential_echo:
    "The upstream answer contained the credential, so the gate withheld it.",
  upstream_timeout: "The upstream service did not answer in time.",
  upstream_failure: "The upstream service failed or could not be reached.",
} as const satisfies Record<string, string>

export type EgressReason = keyof typeof EGRESS_HINTS

const REASON = new RegExp(`\\b(${Object.keys(EGRESS_HINTS).join("|")})\\b`)

function isEgressReason(value: string): value is EgressReason {
  return Object.hasOwn(EGRESS_HINTS, value)
}

/** The first known egress refusal code named in `text`, or null. */
export function egressReasonIn(text: string): EgressReason | null {
  const found = REASON.exec(text)?.[1]
  return found !== undefined && isEgressReason(found) ? found : null
}
