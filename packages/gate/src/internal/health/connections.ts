import type { DatabaseSync } from "node:sqlite"
import { fact } from "@eido/schemas"
import type { CheckCode, Fact, GateConnectorHealth } from "@eido/schemas"
import { APPLE_CONNECTOR } from "../apple/apple-routes"
import { PROTON_CALENDAR_CONNECTOR, PROTON_CONNECTOR } from "../bridge/config"
import { getConnectorHealth } from "../connector-health"
import type { ReviewedManifestReader } from "../connector-connect"
import { SIMPLEFIN_CONNECTOR } from "../connector-secrets"
import { getConnectorState } from "../connectors"
import { FILES_CONNECTOR } from "../files/file-reads"
import { GMAIL_CONNECTOR } from "../gmail-writers"
import { MESSAGES_CONNECTOR } from "../messages/destinations"
import { revokedClient } from "../oauth-refresh"
import { pinUpdate } from "../repin"
import { THINGS_CONNECTOR } from "../things/things-routes"
import type { Seen } from "./seen"

// One word for how each connection stands, from the health rows its reads leave behind. The words
// a person reads for it are in the feature's own declaration (packages/schemas/src/setup).

/** The check that speaks for each connector, by the gate's name for the connector. */
export const CONNECTION_CHECKS = {
  [GMAIL_CONNECTOR]: "gmail.connection",
  drive: "google-drive.connection",
  [PROTON_CONNECTOR]: "proton-mail.connection",
  [PROTON_CALENDAR_CONNECTOR]: "proton-calendar.connection",
  [THINGS_CONNECTOR]: "things.connection",
  [APPLE_CONNECTOR]: "apple.connection",
  [MESSAGES_CONNECTOR]: "messages.connection",
  [FILES_CONNECTOR]: "files.connection",
  [SIMPLEFIN_CONNECTOR]: "simplefin.connection",
} as const

type Connector = keyof typeof CONNECTION_CHECKS
type Row = GateConnectorHealth["connectors"][number]
/** The answers that every connection can give. */
export type ConnectionCode = CheckCode<(typeof CONNECTION_CHECKS)[Connector]>

export const isConnector = (name: string): name is Connector =>
  Object.hasOwn(CONNECTION_CHECKS, name)

/** Why a connector that is on does not work; the gate's breaker word `open` means it gave up. */
function failing(row: Row): ConnectionCode {
  if (row.lastError === "Daily limit") return "daily-limit"
  if (row.lastError === "unreachable") return "offline"
  if (row.lastError === "rate_limited") return "slowed"
  return row.health === "open" ? "not-answering" : "retrying"
}

/** One connector's answer. `row` is undefined for one that was never connected. */
export function connectionFact(
  name: Connector,
  row: Row | undefined,
  more: {
    enabled: boolean
    drifted: boolean
    /** Which of Gmail's two sign-ins Google ended. */
    revoked?: "read" | "write" | undefined
    /** A newer reviewed manifest waits for the owner's signature. */
    review?: boolean
    certificateChanged?: boolean | undefined
    /** It has answered at least once. */
    answered?: boolean
  }
): Fact {
  const check = CONNECTION_CHECKS[name]
  if (row === undefined) return fact(check, "off")
  if (!more.enabled) {
    if (more.drifted) return fact(check, "changed")
    if (row.lastError !== "auth_failed") return fact(check, "turned-off")
    return name === GMAIL_CONNECTOR && more.revoked !== undefined
      ? fact(
          "gmail.connection",
          more.revoked === "read" ? "reading-refused" : "writing-refused"
        )
      : fact(check, "refused")
  }
  if (row.unavailable !== undefined) return fact(check, "signed-out")
  if (row.health === "healthy")
    return fact(check, more.review === true ? "review" : "healthy")
  if (
    name === PROTON_CONNECTOR &&
    row.lastError === "handshake_failed" &&
    more.certificateChanged === true
  )
    return fact("proton-mail.connection", "certificate-changed")
  if (name === SIMPLEFIN_CONNECTOR && row.lastError === "payment_required")
    return fact("simplefin.connection", "payment-due")
  if (name === THINGS_CONNECTOR) {
    if (row.lastError === "not_open" && row.health === "open")
      return fact("things.connection", "not-open")
    // Things that has never answered is usually behind a question of macOS on the Mac's screen.
    if (row.lastError === "timeout" && more.answered === false)
      return fact(check, "not-answering")
  }
  return fact(check, failing(row))
}

/** Each connection's answer. Without `reviewed` and `seen`, only what the stored rows say. */
export function connectionFacts(input: {
  db: DatabaseSync
  now: number
  reviewed?: ReviewedManifestReader
  seen?: Pick<Seen, "bridgeCertificateChanged">
}): Fact[] {
  const { db, reviewed, seen, now } = input
  const rows = new Map(
    getConnectorHealth(db, now).map((row) => [row.name, row])
  )
  const answered = new Set(
    db
      .prepare("SELECT name FROM connectors WHERE last_success_at IS NOT NULL")
      .all()
      .map((row) => String(row["name"]))
  )
  return Object.keys(CONNECTION_CHECKS)
    .filter(isConnector)
    .flatMap((name) => {
      const row = rows.get(name)
      // Files has no health row of its own until something is changed there; `folderFacts` answers.
      if (name === FILES_CONNECTOR && row === undefined) return []
      const pin = row === undefined ? undefined : getConnectorState(db, name)
      const revoked =
        name === GMAIL_CONNECTOR && pin?.enabled === false
          ? revokedClient(db, name)
          : undefined
      return [
        connectionFact(name, row, {
          enabled: pin?.enabled === true,
          drifted: pin !== undefined && pin.drift !== null,
          ...(revoked === "read" || revoked === "write" ? { revoked } : {}),
          review: pinUpdate(db, name, reviewed?.(name)) !== undefined,
          certificateChanged: seen?.bridgeCertificateChanged,
          answered: answered.has(name),
        }),
      ]
    })
}
