import type { DatabaseSync } from "node:sqlite"
import { errorFields, fact } from "@eido/schemas"
import type { Fact } from "@eido/schemas"
import { CLEAN_KEY, MAX_SAVED } from "../clean/store"
import type { CleanStore } from "../clean/store"
import { ControlStateError } from "../control-checkpoint"
import { SIMPLEFIN_KEY } from "../connector-secrets"
import type { ReviewedManifestReader } from "../connector-connect"
import { FILES_CONNECTOR } from "../files/file-reads"
import { vaultKey } from "../google-connect"
import type { Log } from "../http"
import type { PassCommandStates } from "../pass/routes"
import { routinesState } from "../routines/table"
import { STAND_INS_KEY } from "../stand-ins/store"
import type { StandIns } from "../stand-ins/store"
import type { Vault, VaultKey } from "../vault/vault"
import { accessFacts } from "./access"
import { connectionFacts } from "./connections"
import type { CoreFacts } from "./core-facts"
import { inboxFacts } from "./inbox"
import {
  activityFacts,
  alertFacts,
  checkpointFacts,
  passkeyFacts,
} from "./safety"
import type { Seen } from "./seen"
import {
  claudeFacts,
  companyFacts,
  conversationFacts,
  driveFacts,
  folderFacts,
  passFacts,
  sendingFacts,
} from "./signed"
import type { Stored } from "./stored"

// What the gate knows about its own state, for the guided setup and the doctor (ADR 0029): ids and
// codes from eido's own declarations. It reads what the gate already has (health rows, signed
// values, what it met since it started) and whether the vault holds a secret; it calls nobody, so
// opening the page changes nothing and works while the internet is away.

export type HealthSources = {
  db: DatabaseSync
  seen: Seen
  stored: Stored
  vault: Vault | undefined
  /** The text cleaner's saved texts; undefined when its file could not be opened. */
  clean: Pick<CleanStore, "count"> | undefined
  /** The list of hidden people; undefined when its file could not be opened. */
  standIns: Pick<StandIns, "holds"> | undefined
  core: Pick<CoreFacts, "read">
  reviewed: ReviewedManifestReader
  /** What the Mac's settings turn on. */
  configured: {
    /** Gmail's two Google clients: one reads, one writes. */
    gmail: { read: boolean; write: boolean }
    drive: boolean
    simplefin: boolean
    fileHelper: boolean
    /** Whether each password manager's pinned command can run. */
    passCommands: PassCommandStates
    /** The key alerts are signed with; undefined without a contact address. */
    alertKey: VaultKey | undefined
    apns: boolean
    /** This gate can check by itself that it may have Messages send a text. */
    checksSending: boolean
    /** A relay is set, so Claude can be linked. */
    assistant: boolean
    /** Calls to AI companies go through the owner's own Headroom. */
    headroom: boolean
  }
  log: Log
  now: () => Date
}

/** Whether each Google client is set and signed in. */
async function googleFacts(input: HealthSources): Promise<Fact[]> {
  const { configured, stored, seen } = input
  const { read, write } = configured.gmail
  const facts: Fact[] = [
    fact("gmail.client", read || write ? "set" : "off"),
    fact("google-drive.client", configured.drive ? "set" : "off"),
  ]
  const [reads, writes] = await Promise.all([
    read && stored.has(vaultKey("gmail-read", "refresh_token")),
    write && stored.has(vaultKey("gmail", "refresh_token")),
  ])
  // A vault that cannot be read is no sign that a sign-in is missing.
  if (reads !== undefined && writes !== undefined)
    facts.push(
      fact(
        "gmail.sign-in",
        reads && writes
          ? "both"
          : reads
            ? "no-writing"
            : writes
              ? "no-reading"
              : "none"
      )
    )
  const gmail = ["gmail:read", "gmail:write"].flatMap(
    (client) => seen.googleEnds.get(client) ?? []
  )
  if (gmail.length > 0)
    facts.push(
      fact("gmail.sign-in-lasts", gmail.includes(true) ? "one-week" : "lasts")
    )
  const drive = seen.googleEnds.get("drive:read")
  if (drive !== undefined)
    facts.push(fact("google-drive.sign-in-lasts", drive ? "one-week" : "lasts"))
  return facts
}

async function simplefinFacts(input: HealthSources): Promise<Fact[]> {
  if (input.configured.simplefin) return [fact("simplefin.setting", "on")]
  return [
    fact(
      "simplefin.setting",
      (await input.stored.has(SIMPLEFIN_KEY)) === true ? "token-only" : "off"
    ),
  ]
}

/**
 * Whether a cleaned text can be brought back. Asks for the count and for the key's presence alone:
 * reading a saved text would make a key where there is none.
 */
async function cleanFacts({
  vault,
  clean,
  stored,
}: HealthSources): Promise<Fact[]> {
  if (vault === undefined) return [fact("clean.saved", "off")]
  if (clean === undefined) return [fact("clean.saved", "not-readable")]
  const held = await stored.has(CLEAN_KEY)
  if (held === undefined) return [fact("clean.saved", "locked")]
  const saved = clean.count()
  if (!held && saved > 0) return [fact("clean.saved", "no-key")]
  return [fact("clean.saved", saved >= MAX_SAVED ? "full" : "ready")]
}

/**
 * Whether the list of hidden people can be opened. Asks whether anybody is in it and whether its
 * key is there, never who.
 */
async function standInFacts({
  vault,
  standIns,
  stored,
}: HealthSources): Promise<Fact[]> {
  const list = (
    code: "ready" | "off" | "locked" | "no-key" | "not-readable"
  ) => [fact("stand-ins.list", code)]
  if (vault === undefined) return list("off")
  if (standIns === undefined) return list("not-readable")
  const held = await stored.has(STAND_INS_KEY)
  if (held === undefined) return list("locked")
  return list(!held && standIns.holds() ? "no-key" : "ready")
}

function coreFacts(core: HealthSources["core"]): readonly Fact[] {
  const last = core.read()
  if (last === "waiting") return []
  return last === "silent" ? [fact("search.index", "not-reporting")] : last
}

/** The gate's facts, then core's. A later fact for the same check stands. */
export async function healthFacts(input: HealthSources): Promise<Fact[]> {
  const { db, seen, stored, vault, configured, now } = input
  const at = now().getTime()
  /** One area that cannot be read leaves out its own answers and no other's. */
  const area = async (
    name: string,
    read: () => readonly Fact[] | Promise<readonly Fact[]>
  ): Promise<readonly Fact[]> => {
    try {
      return await read()
    } catch (error) {
      // Denied control state: `vault.checkpoint` says so, and nothing else can be said.
      if (!(error instanceof ControlStateError))
        input.log("health_facts_failed", { area: name, ...errorFields(error) })
      return []
    }
  }
  const connections = await area("connections", () =>
    connectionFacts({ db, reviewed: input.reviewed, seen, now: at })
  )
  const stands = (check: string, code: string) =>
    connections.some((f) => f.check === check && f.code === code)
  const areas = await Promise.all([
    area("checkpoint", () => checkpointFacts(db)),
    area("activity", () => activityFacts(seen)),
    area("passkeys", () => passkeyFacts(db, now)),
    area("alerts", () =>
      alertFacts({
        db,
        seen,
        stored,
        key: configured.alertKey,
        apns: configured.apns,
      })
    ),
    area("google", () => googleFacts(input)),
    area("simplefin", () => simplefinFacts(input)),
    area("clean", () => cleanFacts(input)),
    area("stand-ins", () => standInFacts(input)),
    area("routines", () => [
      fact(
        "routines.list",
        routinesState(db).verified ? "ready" : "unverified"
      ),
    ]),
    area("folders", () => folderFacts(db, seen, configured.fileHelper)),
    area("conversations", () =>
      conversationFacts(db, stands("messages.connection", "healthy"))
    ),
    area("sending", () => sendingFacts(db, configured.checksSending)),
    area("drive", () => driveFacts(db, vault, seen)),
    area("pass", () =>
      passFacts({
        db,
        commands: configured.passCommands,
        stored,
        seen,
        now: at,
      })
    ),
    area("companies", () =>
      companyFacts(db, stored, seen, configured.headroom)
    ),
    area("inbox", () => inboxFacts(db, configured.gmail.write)),
    area("claude", () => claudeFacts(seen, configured.assistant)),
    area("access", () => accessFacts(db, configured.assistant)),
  ])
  return [
    ...areas.flat(),
    // The folders' own reads say more than a row that is well.
    ...connections.filter(
      ({ check, code }) =>
        check !== `${FILES_CONNECTOR}.connection` || code !== "healthy"
    ),
    ...coreFacts(input.core),
  ]
}
