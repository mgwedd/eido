// A stand-in Proton Bridge as a process of its own, for a test that runs the gate as one too and
// cannot import gate internals (apps/web/test/inbox-catch-up.e2e.test.ts). The test starts this file
// by path with an IPC channel and sends it requests. It also makes what a gate needs to use the
// mailbox: a control database with the reviewed Proton connector, access rules and the test's
// passkey, and a development vault with the Bridge password. All of it is synthetic.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { REVIEWED_MANIFESTS, validateConnectorManifest } from "@eido/schemas"
import { BRIDGE_PASSWORD_KEY } from "../bridge/bridge"
import { startFakeBridge } from "../bridge/fake-bridge"
import type { FakeBridge, FakeMailbox, Mishap } from "../bridge/fake-bridge"
import { createTestCertificate } from "../bridge/test-certificate"
import { openControlDb } from "../control-db"
import { signedAccess, signedPin } from "../test-fixtures"
import { FileVault } from "../vault/file-vault"

type Mail = {
  paths: string[]
  arrives: "before" | "unindexed" | "during"
  raw: string
  received: string
  seen: boolean
  starred: boolean
}

/** What the owner does in Proton's own app, or what arrives there. A message is its place in the file. */
export type Happening =
  | { does: "move"; mail: number; to: string }
  | { does: "star"; mail: number }
  /** Another sender's message under the UID and the Proton id of this one. */
  | { does: "replace"; mail: number; from: string }
  | { does: "arrive"; mail: number }

/** What goes wrong when a command names the message, which is then in `path`. */
export type Fault = {
  mail: number
  path: string
  verb: "COPY" | "MOVE" | "STORE"
  how: "drop-before" | "drop-after" | "refuse"
  /** Kills this process at the same moment. */
  kill?: number
}

export type MailboxRequest =
  | {
      ask: "start"
      mail: string
      username: string
      gateDir: string
      vault: string
      /** Someone whose mail eido may only look at. */
      onlyLook: string
      passkey: { credentialId: string; publicKey: string }
    }
  /** `happenings` come right before the next command that changes something. */
  | { ask: "plan"; happenings: Happening[]; faults: Fault[] }
  | { ask: "now"; happenings: Happening[] }
  | { ask: "look" }

/** A message: the mailboxes it is in, by their full path, and its flags. */
export type Kept = {
  paths: string[]
  seen: boolean
  starred: boolean
}

export type Look = {
  mail: Kept[]
  /** Every message counted in every mailbox, with the UIDs given out there so far. */
  mailboxes: Record<string, { messages: number; uidsUsed: number }>
  /** The IMAP commands so far that read no message. */
  commands: string[]
  sent: number
  takenOutFirst: number
  /** The faults that have not happened, a refusal aside. */
  faultsLeft: number
}

const PASSWORD = "synthetic-bridge-password"
const INBOX = "INBOX"
/** Bridge asks Proton every 20 to 40 seconds what is new; here a test waits for it. */
const NEWS_MS = 2_000
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")
const CHANGES = /^UID (COPY|MOVE|STORE) (\S+) /

const imapDay = (iso: string): string => {
  const date = new Date(iso)
  const day = String(date.getUTCDate()).padStart(2, "0")
  return `${day}-${MONTHS[date.getUTCMonth()] ?? ""}-${String(date.getUTCFullYear())}`
}

const names = (set: string, uid: number): boolean =>
  set.split(",").some((part) => {
    const [low = "", high = low] = part.split(":")
    return uid >= Number(low) && uid <= Number(high)
  })

type Message = Mail & { bytes: Buffer; flags: string[] }

let bridge: FakeBridge | undefined
let messages: Message[] = []
let happenings: Happening[] = []
let faults: Fault[] = []

const running = (): FakeBridge => {
  if (bridge === undefined) throw new Error("the mailbox is not started")
  return bridge
}
const messageAt = (place: number): Message => {
  const found = messages[place]
  if (found === undefined) throw new Error(`no message ${String(place)}`)
  return found
}
const mailboxAt = (path: string): FakeMailbox => {
  const found = running().mailboxes.get(path)
  if (found === undefined) throw new Error(`no mailbox ${path}`)
  return found
}

function put(box: FakeMailbox, message: Message): void {
  box.messages.push({
    uid: box.uidNext,
    raw: message.bytes,
    flags: message.flags,
    received: imapDay(message.received),
  })
  box.uidNext += 1
}

function happen(happening: Happening): void {
  const message = messageAt(happening.mail)
  switch (happening.does) {
    case "move":
      running().owner.move(message.bytes, happening.to)
      break
    case "star":
      message.flags.push("\\Flagged")
      break
    case "arrive":
      for (const path of message.paths) put(mailboxAt(path), message)
      break
    case "replace": {
      const other = Buffer.from(
        message.bytes
          .toString("utf8")
          .replace(/^From: .*$/m, `From: ${happening.from}`)
      )
      for (const box of running().mailboxes.values())
        for (const shown of box.messages)
          if (shown.raw === message.bytes) shown.raw = other
      running().proton.delete(message.bytes)
      message.bytes = other
    }
  }
}

function mishap(command: string): Mishap | undefined {
  const [, verb, set = ""] = CHANGES.exec(command) ?? []
  if (verb === undefined) return undefined
  for (const happening of happenings.splice(0)) happen(happening)
  const fault = faults.find((one) => {
    const { bytes } = messageAt(one.mail)
    const uid = mailboxAt(one.path).messages.find(
      ({ raw }) => raw === bytes
    )?.uid
    return one.verb === verb && uid !== undefined && names(set, uid)
  })
  if (fault === undefined) return undefined
  if (fault.how === "refuse")
    return {
      no: "labeling messages: failed to label messages: Message is busy (Code=2501, Status=0)",
    }
  faults = faults.filter((one) => one !== fault)
  if (fault.kill !== undefined) process.kill(fault.kill, "SIGKILL")
  return fault.how
}

async function start(
  request: Extract<MailboxRequest, { ask: "start" }>
): Promise<object> {
  // The file is written by core's own test support, a moment before.
  const mail = JSON.parse(readFileSync(request.mail, "utf8")) as Mail[]
  messages = mail.map((one) => ({
    ...one,
    bytes: Buffer.from(one.raw, "base64"),
    flags: [
      ...(one.seen ? ["\\Seen"] : []),
      ...(one.starred ? ["\\Flagged"] : []),
    ],
  }))
  const box = (uidValidity: number, ...listFlags: string[]): FakeMailbox => ({
    uidValidity,
    uidNext: 1,
    messages: [],
    ...(listFlags.length === 0 ? {} : { listFlags }),
  })
  const mailboxes: Record<string, FakeMailbox> = {
    [INBOX]: box(11),
    Sent: box(12, "\\Sent"),
    Drafts: box(13, "\\Drafts"),
    Archive: box(14, "\\Archive"),
    Spam: box(15, "\\Junk"),
    Trash: box(16, "\\Trash"),
    Labels: box(17, "\\Noselect"),
    Folders: box(18, "\\Noselect"),
    "Labels/Receipts": box(19),
    "Folders/Club": box(20),
    "Folders/Keep": box(21),
  }
  const certificate = createTestCertificate()
  bridge = await startFakeBridge({
    username: request.username,
    password: PASSWORD,
    mailboxes,
    mishap,
    starttls: certificate,
  })
  process.once("exit", certificate.cleanup)
  setInterval(bridge.news, NEWS_MS)
  for (const message of messages)
    if (message.arrives === "before")
      for (const path of message.paths) put(mailboxAt(path), message)

  const vault = new FileVault({ path: request.vault, devFlag: true })
  await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
  const reviewed = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS["proton-mail"])
  )
  if (!reviewed.ok) throw new Error(reviewed.errors.join("; "))
  const db = openControlDb(join(request.gateDir, "eido-control.db"))
  try {
    signedPin(db, reviewed.value)
    // A line about a person, so the gate holds every sender on a list to the rules.
    signedAccess(db, {
      groups: [
        {
          id: "only-look",
          kind: "person",
          name: "Only look",
          match: [request.onlyLook],
          about: "",
          areas: [],
        },
      ],
      lines: [{ party: "eido", thing: "group:only-look", act: 0 }],
    })
    db.prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
    ).run(
      request.passkey.credentialId,
      request.passkey.publicKey,
      new Date().toISOString()
    )
  } finally {
    db.close()
  }
  return {
    EIDO_BRIDGE_HOST: bridge.host,
    EIDO_BRIDGE_IMAP_PORT: String(bridge.imapPort),
    EIDO_BRIDGE_SMTP_PORT: String(bridge.smtpPort),
    EIDO_BRIDGE_USERNAME: request.username,
    EIDO_BRIDGE_CERT_PATH: certificate.certPath,
    EIDO_BRIDGE_CERT_SHA256: certificate.sha256,
  }
}

function look(): Look {
  const { mailboxes, news, imapCommands, sent, takenOutFirst } = running()
  // From here on Bridge shows what Proton has.
  news()
  const shown = new Map<Buffer, string[]>()
  for (const [path, { messages: held }] of mailboxes)
    for (const { raw } of held)
      shown.set(raw, [...(shown.get(raw) ?? []), path].sort())
  return {
    mail: messages.map(({ bytes, flags }) => ({
      paths: shown.get(bytes) ?? [],
      seen: flags.includes("\\Seen"),
      starred: flags.includes("\\Flagged"),
    })),
    mailboxes: Object.fromEntries(
      [...mailboxes].map(([path, { messages: held, uidNext }]) => [
        path,
        { messages: held.length, uidsUsed: uidNext - 1 },
      ])
    ),
    commands: imapCommands.filter((command) => !/FETCH/.test(command)),
    sent: sent.length,
    takenOutFirst: takenOutFirst.length,
    faultsLeft: faults.filter(({ how }) => how !== "refuse").length,
  }
}

async function answer(request: MailboxRequest): Promise<object> {
  switch (request.ask) {
    case "start":
      return start(request)
    case "plan":
      happenings = [...request.happenings]
      faults = [...request.faults]
      return {}
    case "now":
      request.happenings.forEach(happen)
      return {}
    case "look":
      return look()
  }
}

if (import.meta.main) {
  process.on("message", (request: MailboxRequest) => {
    void answer(request).then(
      (value) => process.send?.({ value }),
      (error: unknown) => process.send?.({ error: String(error) })
    )
  })
  // The test is done, or gone: so is this process, and with it the certificate it made.
  process.on("SIGTERM", () => process.exit(0))
  process.on("disconnect", () => process.exit(0))
}
