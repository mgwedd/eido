import type { DatabaseSync } from "node:sqlite"
import { plainAddress } from "./assistant/email-rules"
import { BRIDGE_PASSWORD_KEY } from "./bridge/bridge"
import { PROTON_CONNECTOR } from "./bridge/config"
import { getPinnedManifest } from "./connectors"
import { GMAIL_CONNECTOR, GMAIL_SEND_PATH } from "./gmail-writers"
import type { Vault } from "./vault/vault"

// The accounts eido can send email from now: the connector is on, its sending sign-in is stored,
// and the gate knows the address, so the owner can be shown it before they sign.

export type MailSender = { connector: string; address: string }

type Sources = {
  db: DatabaseSync
  /** The vault the Gmail writes read; absent when Gmail is not configured. */
  gmail?: Pick<Vault, "get">
  /** The Bridge username, which mail is sent from, and its vault; absent without Bridge. */
  proton?: { address: string; vault: Pick<Vault, "get"> }
}

function connectorRow(db: DatabaseSync, name: string) {
  const row = db
    .prepare(
      "SELECT enabled, health, account_email FROM connectors WHERE name = ?"
    )
    .get(name)
  // One that eido has stopped calling would refuse the email after the owner approved it.
  return row?.["enabled"] === 1 && row["health"] !== "open" ? row : undefined
}

/**
 * Whether Gmail's pin lets the gate send a new email. An older pin has no route for it, so the
 * email would fail after the owner approved it; they sign the newer one under Connectors.
 */
function gmailPinSends(db: DatabaseSync): boolean {
  return (
    getPinnedManifest(db, GMAIL_CONNECTOR)?.operations.some(
      (op) =>
        op.intentKind === "email.send" &&
        op.routes?.some((route) => route.pathPattern === GMAIL_SEND_PATH)
    ) === true
  )
}

/** Each account that can send, Gmail first. */
export async function mailSenders(
  sources: Sources
): Promise<readonly MailSender[]> {
  const senders: MailSender[] = []
  const add = (connector: string, address: unknown) => {
    const plain =
      typeof address === "string" ? plainAddress(address) : undefined
    if (plain !== undefined) senders.push({ connector, address: plain })
  }
  const gmail = connectorRow(sources.db, GMAIL_CONNECTOR)
  if (
    gmail !== undefined &&
    gmailPinSends(sources.db) &&
    (await sources.gmail?.get({
      connector: GMAIL_CONNECTOR,
      kind: "refresh_token",
      client: "write",
    })) !== undefined
  )
    add(GMAIL_CONNECTOR, gmail["account_email"])
  if (
    sources.proton !== undefined &&
    connectorRow(sources.db, PROTON_CONNECTOR) !== undefined &&
    (await sources.proton.vault.get(BRIDGE_PASSWORD_KEY)) !== undefined
  )
    add(PROTON_CONNECTOR, sources.proton.address)
  return senders
}
