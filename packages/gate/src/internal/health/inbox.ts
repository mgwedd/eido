import type { DatabaseSync } from "node:sqlite"
import { fact } from "@eido/schemas"
import type { Fact } from "@eido/schemas"
import { PROTON_CONNECTOR } from "../bridge/config"
import { getConnectorState, intentBindings } from "../connectors"
import { GMAIL_CONNECTOR } from "../gmail-writers"

/** The mailboxes eido can clear, as the person knows them. */
const MAILBOXES: Readonly<Record<string, string>> = {
  [PROTON_CONNECTOR]: "Proton Mail",
  [GMAIL_CONNECTOR]: "Gmail",
}

const names = (connectors: readonly string[]): string =>
  connectors
    .map((connector) => MAILBOXES[connector] ?? "your mail")
    .join(" and ")

/** Which connected mailbox still runs on a signed setup from before eido could clear one. */
function mailboxFact(db: DatabaseSync, gmailWrites: boolean): Fact {
  // Throws while the signed setups cannot be checked, so that no mailbox is called disconnected.
  const able = new Set(
    intentBindings(db, "email.sort").map(({ connector }) => connector)
  )
  const connected = Object.keys(MAILBOXES).filter(
    (connector) =>
      (connector !== GMAIL_CONNECTOR || gmailWrites) &&
      getConnectorState(db, connector)?.enabled === true
  )
  if (connected.length === 0) return fact("inbox.mailbox", "off")
  const old = connected.filter((connector) => !able.has(connector))
  return old.length === 0
    ? fact("inbox.mailbox", "on")
    : fact("inbox.mailbox", "needs-setup", names(old))
}

/** How the clearings and undos under way stand; the row says so, whatever this process has met. */
function batchFact(db: DatabaseSync): Fact {
  const under = db
    .prepare(
      `SELECT CASE WHEN json_valid(i.payload_json)
                   THEN json_extract(i.payload_json, '$.connector') END AS connector,
              MAX(r.paused) AS paused
       FROM mail_sort_runs r JOIN intents i ON i.id = r.intent_id
       WHERE r.phase != 'ended' GROUP BY 1 ORDER BY 1 DESC`
    )
    .all()
  if (under.length === 0) return fact("inbox.batch", "none")
  const paused = under.flatMap((row) =>
    row["paused"] === 1 ? [String(row["connector"])] : []
  )
  return paused.length === 0
    ? fact("inbox.batch", "running")
    : fact("inbox.batch", "paused", names(paused))
}

/** Whether eido may clear the owner's inbox, and how a clearing that is under way stands. */
export const inboxFacts = (db: DatabaseSync, gmailWrites: boolean): Fact[] => [
  mailboxFact(db, gmailWrites),
  batchFact(db),
]
