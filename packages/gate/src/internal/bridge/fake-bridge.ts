import { createServer } from "node:net"
import {
  createSecureContext,
  createServer as createTlsServer,
  TLSSocket,
} from "node:tls"
import type { AddressInfo, Server, Socket } from "node:net"

// Test support (#195): a local fake Proton Bridge, IMAP and SMTP, on a configurable host and
// port (0 picks a free one), so the adapter tests run on macOS and Windows alike without
// Bridge. It speaks just enough of each protocol for the adapter, answers anything else with
// BAD or 502, and records every client command (LOGIN and AUTH arguments redacted, literal
// bytes left out) so tests can assert what the gate sent, for example that it never sent
// EXPUNGE. It also keeps every line received, unredacted (`imapLines`, `smtpLines`), so a test
// can check where a credential went on the wire. All mail and credentials in it are synthetic.
// With `starttls` it starts in clear text, offers STARTTLS on both protocols (#197) and refuses
// LOGIN and AUTH until the connection is upgraded, as Bridge's default ports do.
//
// COPY, MOVE, STORE and CREATE do what Bridge's source does with them:
// - Two truths. `mailboxes` is Bridge's own view; `proton` is where Proton has each message. Labels
//   add up and folders exclude each other. Bridge's view catches up on `news()`.
// - A message already in the destination is first taken out of it, at Proton too.
// - MOVE takes a message out of its source when the source is a label or the destination is not.
// - A session acts on the messages it saw at its last SELECT or NOOP.
// - COPYUID lists its sources and its new UIDs each sorted, and names every source asked for.
// Two mailboxes hold the same message when they hold the same `raw` buffer and `flags` array.

export type FakeMessage = {
  uid: number
  raw: Buffer
  flags: string[]
  /** When it was received, for SEARCH SINCE and INTERNALDATE; without it the message is always recent. */
  received?: string
  /** The From list of its ENVELOPE, when the simple parser here would not get it right. */
  envelopeFrom?: string
  /** Bridge cannot open it: a FETCH that needs its headers answers NO with this. */
  broken?: string
  /** Override RFC822.SIZE to emulate a Bridge that underreports the actual bytes. */
  reportedSize?: number
}
export type FakeMailbox = {
  uidValidity: number
  uidNext: number
  messages: FakeMessage[]
  /** Extra LIST flags, such as \Noselect. */
  listFlags?: string[]
}
/**
 * What goes wrong with one command:
 * - drop-before, drop-after: the connection breaks before or after Bridge acted
 * - no: Bridge answers NO and nothing changed
 * - no-half: Proton took the first half of the change, then Bridge answers NO and shows the old state
 * - no-copyuid, short-copyuid: OK, without the new UIDs, or naming all but one of them
 */
export type Mishap =
  | "drop-before"
  | "drop-after"
  | "no-half"
  | "no-copyuid"
  | "short-copyuid"
  | { no: string }
export type SentMail = { from: string; to: string[]; data: string }

export type FakeBridgeOptions = {
  host?: string
  imapPort?: number
  smtpPort?: number
  username: string
  password: string
  /** Defaults to IMAP4rev1, MOVE and UIDPLUS. */
  capabilities?: readonly string[]
  /** Mailboxes by path; INBOX, Drafts and Trash exist when not given. */
  mailboxes?: Record<string, FakeMailbox>
  /** Leave RFC822.SIZE out of FETCH answers, as a Bridge that does not report sizes. */
  omitSize?: boolean
  /** How many labels and how many folders the plan has room for. Defaults to any number. */
  labelLimit?: number
  /** Called with each IMAP command as recorded in `imapCommands`. */
  mishap?: (command: string) => Mishap | undefined
  /** Tell every FETCH of headers of a change of flags too, as another session's STORE does. */
  flagNews?: boolean
  /** Delay every UID FETCH answer, so concurrent sessions overlap. */
  fetchDelayMs?: number
  /** Answer RCPT for these addresses with a refusal. */
  refuseRecipients?: readonly string[]
  /** Take the message and close the connection without answering, or refuse it. */
  afterData?: "drop" | "refuse"
  /** Test-only implicit TLS certificate and key. */
  implicitTls?: { cert: string; key: string }
  /** Test-only certificate and key served after STARTTLS on IMAP and SMTP. */
  starttls?: { cert: string; key: string }
}

/** What the fake records and serves; the servers share it with the returned FakeBridge. */
type FakeState = Pick<
  FakeBridge,
  | "mailboxes"
  | "imapCommands"
  | "smtpCommands"
  | "imapLines"
  | "smtpLines"
  | "sent"
  | "imapSessions"
  | "fetched"
  | "proton"
  | "takenOutFirst"
>

export type FakeBridge = {
  host: string
  imapPort: number
  smtpPort: number
  mailboxes: Map<string, FakeMailbox>
  /** IMAP commands as `COMMAND args`, the tag removed. */
  imapCommands: string[]
  smtpCommands: string[]
  /** Every line received, as sent and unredacted; IMAP literal bytes left out. */
  imapLines: string[]
  smtpLines: string[]
  sent: SentMail[]
  /** The mailboxes a message is in at Proton, by its `raw` buffer. */
  proton: Map<Buffer, Set<string>>
  /**
   * Messages Bridge took out of a mailbox to put them there again. Each is one failure away from
   * being in no folder, so a sorter leaves this empty.
   */
  takenOutFirst: { raw: Buffer; path: string }[]
  /** Bridge asks Proton for news: its mailboxes now show what Proton has. */
  news: () => void
  /** The owner does this in Proton's own app; Bridge shows it at once. */
  owner: {
    move: (raw: Buffer, to: string) => void
    label: (raw: Buffer, label: string, on: boolean) => void
  }
  /** IMAP sessions open now and the most that were open at once. */
  imapSessions: { open: number; peak: number }
  /** How many messages the answers to FETCH named, over all sessions. */
  fetched: { count: number }
  close: () => Promise<void>
}

const CRLF = "\r\n"

/** A synthetic RFC 5322 message. */
export function rawMessage(fields: {
  messageId: string
  subject: string
  body: string
  references?: string
  inReplyTo?: string
  from?: string
  to?: string
  cc?: string
  replyTo?: string
  /**
   * Header lines a receiving host added before it handed the message to Bridge, topmost first
   * (for example an `Authentication-Results: ...` line). They come before every other header,
   * the way a host prepends them. A line may be folded with CRLF and a leading space.
   */
  received?: readonly string[]
  /** The id Bridge puts above every header the message came with. */
  protonId?: string
}): Buffer {
  const lines = [
    ...(fields.protonId === undefined
      ? []
      : [`X-Pm-Internal-Id: ${fields.protonId}`]),
    ...(fields.received ?? []),
    `From: ${fields.from ?? "Sender <sender@example.invalid>"}`,
    `To: ${fields.to ?? "Owner <owner@example.invalid>"}`,
    ...(fields.cc === undefined ? [] : [`Cc: ${fields.cc}`]),
    ...(fields.replyTo === undefined ? [] : [`Reply-To: ${fields.replyTo}`]),
    `Subject: ${fields.subject}`,
    `Message-ID: ${fields.messageId}`,
    ...(fields.references === undefined
      ? []
      : [`References: ${fields.references}`]),
    ...(fields.inReplyTo === undefined
      ? []
      : [`In-Reply-To: ${fields.inReplyTo}`]),
    "Date: Mon, 19 Oct 2026 09:00:00 +0000",
    "",
    fields.body,
  ]
  return Buffer.from(lines.join(CRLF), "utf8")
}

function emptyMailbox(uidValidity: number): FakeMailbox {
  return { uidValidity, uidNext: 1, messages: [] }
}

/** Splits an IMAP command line into atoms, quoted strings and parenthesized groups. */
function tokens(line: string): string[] {
  const out: string[] = []
  let index = 0
  while (index < line.length) {
    const char = line[index]
    if (char === " ") {
      index += 1
    } else if (char === '"') {
      let value = ""
      index += 1
      while (index < line.length && line[index] !== '"') {
        if (line[index] === "\\") index += 1
        value += line[index] ?? ""
        index += 1
      }
      out.push(value)
      index += 1
    } else if (char === "(") {
      let depth = 0
      const start = index
      do {
        if (line[index] === "(") depth += 1
        if (line[index] === ")") depth -= 1
        index += 1
      } while (depth > 0 && index < line.length)
      out.push(line.slice(start, index))
    } else {
      const start = index
      while (index < line.length && line[index] !== " ") index += 1
      out.push(line.slice(start, index))
    }
  }
  return out
}

function quote(value: string): string {
  return `"${value.replace(/["\\]/g, (match) => `\\${match}`)}"`
}

/** The wire encoding used by IMAP4rev1 servers for non-ASCII mailbox names. */
function encodeMailboxPath(path: string): string {
  return path.replace(/[&\x00-\x1f\x7f-\uffff]+/g, (segment) => {
    const bytes = Buffer.from(segment, "utf16le")
    bytes.swap16()
    return `&${bytes.toString("base64").replace(/=+$/, "").replace(/\//g, ",")}-`
  })
}

function decodeMailboxPath(path: string): string {
  return path.replace(/&([A-Za-z0-9+,]*)-/g, (match, encoded: string) => {
    if (encoded === "") return "&"
    const base64 = encoded.replace(/,/g, "/")
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4)
    const bytes = Buffer.from(padded, "base64")
    if (bytes.length % 2 !== 0) return match
    bytes.swap16()
    return bytes.toString("utf16le")
  })
}

function header(raw: Buffer, name: string): string | undefined {
  const end = raw.indexOf(`${CRLF}${CRLF}`)
  const head = raw
    .subarray(0, end === -1 ? raw.length : end)
    .toString("utf8")
    .replace(/\r\n(?=[ \t])/g, "")
  for (const line of head.split(CRLF)) {
    const colon = line.indexOf(":")
    if (line.slice(0, colon).toLowerCase() === name.toLowerCase()) {
      return line.slice(colon + 1).trim()
    }
  }
  return undefined
}

/** The header lines of these names, in the message's order, repeated ones included. */
function headerFields(raw: Buffer, names: readonly string[]): string {
  const end = raw.indexOf(`${CRLF}${CRLF}`)
  const head = raw.subarray(0, end === -1 ? raw.length : end).toString("utf8")
  const wanted = new Set(names.map((name) => name.toLowerCase()))
  let kept = ""
  for (const line of head.split(/\r\n(?![ \t])/)) {
    const name = line.slice(0, line.indexOf(":")).toLowerCase()
    if (wanted.has(name)) kept += `${line}${CRLF}`
  }
  return `${kept}${CRLF}`
}

/**
 * The messages in a set such as `1,4:6,9:*`, in mailbox order. As RFC 3501 reads it, a range may
 * be written backwards and `*` is the last message. With `places` the set names sequence numbers.
 */
function inSet(
  set: string,
  messages: readonly FakeMessage[],
  places = false
): FakeMessage[] {
  const number = (message: FakeMessage, index: number) =>
    places ? index + 1 : message.uid
  const max = messages.reduce(
    (top, message, index) => Math.max(top, number(message, index)),
    0
  )
  const single = new Set<number>()
  const ranges: [number, number][] = []
  for (const part of set.split(",")) {
    const [low = "", high = low] = part.split(":")
    const a = low === "*" ? max : Number(low)
    const b = high === "*" ? max : Number(high)
    if (a === b) single.add(a)
    else ranges.push([Math.min(a, b), Math.max(a, b)])
  }
  return messages.filter((message, index) => {
    const at = number(message, index)
    return single.has(at) || ranges.some(([a, b]) => at >= a && at <= b)
  })
}

const isLabel = (path: string) => path.startsWith("Labels/")

/** 1,2,3,7 as IMAP writes it: 1:3,7. */
function compressed(uids: readonly number[]): string {
  const sorted = [...uids].sort((a, b) => a - b)
  const parts: string[] = []
  for (let at = 0; at < sorted.length; at += 1) {
    const first = sorted[at] ?? 0
    let last = first
    while (sorted[at + 1] === last + 1) {
      last += 1
      at += 1
    }
    parts.push(first === last ? `${first}` : `${first}:${last}`)
  }
  return parts.join(",")
}

/** An IMAP address list, `((name NIL mailbox host) ...)`, from a header such as `A <a@b>, c@d`. */
function addresses(value: string | undefined): string {
  if (value === undefined) return "NIL"
  const list = value.split(",").map((part) => {
    const match = /^\s*(?:(.*?)\s*<([^>]+)>|([^\s]+))\s*$/.exec(part)
    const name = match?.[1]
    const [mailbox = "", host = ""] = (match?.[2] ?? match?.[3] ?? "").split(
      "@"
    )
    return `(${name === undefined || name === "" ? "NIL" : quote(name)} NIL ${quote(mailbox)} ${quote(host)})`
  })
  return `(${list.join("")})`
}

/** An IMAP date-time, always in UTC. */
function internalDate(message: FakeMessage): string {
  const at = new Date(message.received ?? Date.now()).toUTCString()
  const [, day = "", month = "", year = "", time = ""] = at.split(" ")
  return quote(`${day}-${month}-${year} ${time} +0000`)
}

function envelope({ raw, envelopeFrom }: FakeMessage): string {
  const value = (name: string) => {
    const found = header(raw, name)
    return found === undefined ? "NIL" : quote(found)
  }
  const list = (name: string) => addresses(header(raw, name))
  return `(${value("date")} ${value("subject")} ${envelopeFrom ?? list("from")} ${list("sender")} ${list("reply-to")} ${list("to")} ${list("cc")} NIL ${value("in-reply-to")} ${value("message-id")})`
}

type Session = {
  socket: Socket
  buffer: Buffer
  /** Bytes still to read for an APPEND literal, and where they go. */
  literal?: { tag: string; box: string; flags: string[]; size: number }
  /** `seen` is what the session last saw of the mailbox. */
  selected?: { path: string; readOnly: boolean; seen: FakeMessage[] }
  authenticated: boolean
  /** Set by `drop-after`: no answer leaves any more. */
  muted: boolean
  /** True once STARTTLS has upgraded the connection. */
  upgraded: boolean
}

/**
 * Upgrades a clear-text server socket to TLS after the go-ahead line, discarding anything the
 * client pipelined behind STARTTLS (RFC 3207 section 4.2, RFC 3501 section 6.2.1).
 */
function startTls(
  plain: Socket,
  goAhead: string,
  material: { cert: string; key: string },
  onData: (chunk: Buffer) => void,
  onSecure: (secure: TLSSocket) => void
) {
  plain.removeAllListeners("data")
  plain.pause()
  plain.write(`${goAhead}${CRLF}`, () => {
    const secure = new TLSSocket(plain, {
      isServer: true,
      secureContext: createSecureContext(material),
    })
    secure.on("error", () => undefined)
    secure.on("data", onData)
    onSecure(secure)
  })
}

function transportServer(
  options: FakeBridgeOptions,
  listener: (socket: Socket) => void
): Server {
  return options.implicitTls === undefined
    ? createServer(listener)
    : createTlsServer(options.implicitTls, listener)
}

function imapServer(fake: FakeState, options: FakeBridgeOptions): Server {
  const baseCapabilities = (
    options.capabilities ?? ["IMAP4rev1", "MOVE", "UIDPLUS"]
  ).join(" ")
  const capabilitiesFor = (session: Session) =>
    options.starttls !== undefined && !session.upgraded
      ? `${baseCapabilities} STARTTLS LOGINDISABLED`
      : baseCapabilities
  const send = (session: Session, bytes: string | Buffer) => {
    if (!session.muted) session.socket.write(bytes)
  }
  const write = (session: Session, line: string) =>
    send(session, `${line}${CRLF}`)

  const fail = (session: Session, tag: string, text: string) =>
    write(session, `${tag} NO ${text}`)

  function fetch(
    session: Session,
    tag: string,
    args: string[],
    places: boolean
  ) {
    const seen = session.selected?.seen
    if (seen === undefined) return write(session, `${tag} BAD no mailbox`)
    const items = (args[1] ?? "").replace(/^\(|\)$/g, "").toUpperCase()
    const fields = /BODY\.PEEK\[HEADER\.FIELDS \(([^)]*)\)\]/.exec(items)?.[1]
    const at = new Map(seen.map((message, index) => [message, index + 1]))
    for (const message of inSet(args[0] ?? "", seen, places)) {
      if (message.broken !== undefined && items.includes("BODY.PEEK["))
        return fail(session, tag, message.broken)
      const seq = at.get(message) ?? 0
      fake.fetched.count += 1
      if (options.flagNews === true && fields !== undefined)
        write(
          session,
          `* ${seq} FETCH (UID ${message.uid} FLAGS (${message.flags.join(" ")}))`
        )
      const parts = [`UID ${message.uid}`]
      if (items.includes("FLAGS"))
        parts.push(`FLAGS (${message.flags.join(" ")})`)
      if (items.includes("RFC822.SIZE") && options.omitSize !== true)
        parts.push(`RFC822.SIZE ${message.reportedSize ?? message.raw.length}`)
      if (items.includes("ENVELOPE"))
        parts.push(`ENVELOPE ${envelope(message)}`)
      if (items.includes("INTERNALDATE"))
        parts.push(`INTERNALDATE ${internalDate(message)}`)
      if (fields !== undefined) {
        const block = headerFields(message.raw, fields.split(" "))
        write(
          session,
          `* ${seq} FETCH (${parts.join(" ")} BODY[HEADER.FIELDS (${fields})] {${Buffer.byteLength(block)}}${CRLF}${block})`
        )
      } else if (items.includes("BODY.PEEK[]")) {
        send(
          session,
          `* ${seq} FETCH (${parts.join(" ")} BODY[] {${message.raw.length}}${CRLF}`
        )
        send(session, message.raw)
        send(session, `)${CRLF}`)
      } else {
        write(session, `* ${seq} FETCH (${parts.join(" ")})`)
      }
    }
    write(session, `${tag} OK FETCH completed`)
  }

  function search(session: Session, tag: string, args: string[]) {
    const box = fake.mailboxes.get(session.selected?.path ?? "")
    const at = args.findIndex((arg) => arg.toUpperCase() === "HEADER")
    const from = args.findIndex((arg) => arg.toUpperCase() === "SINCE")
    if (box === undefined || (at === -1 && from === -1))
      return write(session, `${tag} BAD unsupported search`)
    const name = args[at + 1] ?? ""
    const needle = (args[at + 2] ?? "").toLowerCase()
    const since = Date.parse(`${args[from + 1] ?? ""} UTC`)
    const uids = box.messages
      .filter(
        (message) =>
          (at === -1 ||
            (header(message.raw, name) ?? "").toLowerCase().includes(needle)) &&
          (from === -1 ||
            message.received === undefined ||
            Date.parse(message.received) >= since)
      )
      .map((message) => message.uid)
    write(session, `* SEARCH${uids.map((uid) => ` ${uid}`).join("")}`)
    write(session, `${tag} OK UID SEARCH completed`)
  }

  /** Brings what the session saw up to date and tells it, as NOOP and MOVE do. */
  function flush(session: Session) {
    const { selected } = session
    if (selected === undefined) return
    const now = fake.mailboxes.get(selected.path)?.messages ?? []
    const left = new Set(now.map((message) => message.uid))
    const before = selected.seen
    for (let at = before.length - 1; at >= 0; at -= 1)
      // The server's own untagged EXPUNGE response, not a client EXPUNGE command.
      if (!left.has(before[at]?.uid ?? 0)) write(session, `* ${at + 1} EXPUNGE`)
    if (now.length !== before.length) write(session, `* ${now.length} EXISTS`)
    selected.seen = [...now]
  }

  function transfer(
    session: Session,
    tag: string,
    args: string[],
    moving: boolean,
    mishap: Mishap | undefined
  ) {
    const { selected } = session
    const to = decodeMailboxPath(args[1] ?? "")
    const source = fake.mailboxes.get(selected?.path ?? "")
    const target = fake.mailboxes.get(to)
    if (
      selected === undefined ||
      source === undefined ||
      target === undefined ||
      selected.readOnly
    )
      return fail(session, tag, "[TRYCREATE] no such mailbox")
    const asked = inSet(args[0] ?? "", selected.seen)
    const messages = asked.map((message) => message.raw)
    const there = new Set(target.messages.map((message) => message.raw))
    for (const raw of messages)
      if (there.has(raw)) {
        whereAtProton(fake, raw).delete(to)
        fake.takenOutFirst.push({ raw, path: to })
        if (mishap !== "no-half")
          target.messages = target.messages.filter((one) => one.raw !== raw)
      }
    const here = new Set(source.messages.map((message) => message.raw))
    const acted = moving
      ? asked.filter((message) => here.has(message.raw))
      : asked
    for (const message of acted) labelAtProton(fake, message.raw, to)
    if (mishap === "no-half")
      return fail(
        session,
        tag,
        "[TRYCREATE] unlabeling messages: failed to unlabel messages: Message is busy (Code=2501, Status=0)"
      )
    const leaves = moving && (isLabel(selected.path) || !isLabel(to))
    const added = acted.map((message) => {
      const uid = target.uidNext
      target.uidNext += 1
      target.messages.push({ ...message, uid })
      return uid
    })
    if (leaves) {
      const gone = new Set(acted.map((message) => message.raw))
      for (const raw of gone)
        if (selected.path !== to) whereAtProton(fake, raw).delete(selected.path)
      source.messages = source.messages.filter((one) => !gone.has(one.raw))
    }
    const named =
      mishap === "short-copyuid"
        ? { from: asked.slice(1), to: added.slice(1) }
        : { from: asked, to: added }
    const copyUid =
      added.length === 0 || mishap === "no-copyuid"
        ? ""
        : `[COPYUID ${target.uidValidity} ${compressed(named.from.map((message) => message.uid))} ${compressed(named.to)}]`
    if (moving) {
      if (copyUid !== "") write(session, `* OK ${copyUid} moved`)
      flush(session)
      return write(session, `${tag} OK UID MOVE completed`)
    }
    write(session, `${tag} OK ${copyUid} UID COPY completed`)
  }

  function store(session: Session, tag: string, args: string[]) {
    const { selected } = session
    const change = /^([+-])FLAGS(?:\.SILENT)?$/i.exec(args[1] ?? "")
    if (selected === undefined || selected.readOnly || change === null)
      return fail(session, tag, "cannot store")
    const flags = (args[2] ?? "").replace(/^\(|\)$/g, "").split(" ")
    for (const { flags: own } of inSet(args[0] ?? "", selected.seen))
      for (const flag of flags) {
        const at = own.indexOf(flag)
        if (change[1] === "+" && at === -1) own.push(flag)
        if (change[1] === "-" && at !== -1) own.splice(at, 1)
      }
    write(session, `${tag} OK UID STORE completed`)
  }

  function create(session: Session, tag: string, path: string) {
    const [parent = "", ...names] = path.split("/")
    const name = names.at(-1) ?? ""
    const own = [...fake.mailboxes.keys()].filter((other) =>
      /^(Labels|Folders)\//.test(other)
    )
    if (fake.mailboxes.has(path))
      return fail(session, tag, "a mailbox with that name already exists")
    if (!/^(Labels|Folders)$/.test(parent) || name === "")
      return fail(session, tag, "invalid mailbox name: operation not allowed")
    // Proton keeps one set of names for labels and folders, whatever their capitals.
    const taken = own.some(
      (other) =>
        other.slice(other.lastIndexOf("/") + 1).toLowerCase() ===
        name.toLowerCase()
    )
    const full =
      own.filter((other) => other.startsWith(`${parent}/`)).length >=
      (options.labelLimit ?? Number.POSITIVE_INFINITY)
    if (taken || full)
      return fail(
        session,
        tag,
        `422 POST https://mail.example.invalid/core/v4/labels: ${taken ? "Name is taken" : "Limit reached"} (Code=2011, Status=422)`
      )
    fake.mailboxes.set(path, emptyMailbox(1800000000 + fake.mailboxes.size))
    write(session, `${tag} OK CREATE completed`)
  }

  function select(
    session: Session,
    tag: string,
    path: string,
    readOnly: boolean
  ) {
    const decodedPath = decodeMailboxPath(path)
    const box = fake.mailboxes.get(decodedPath)
    if (box === undefined || box.listFlags?.includes("\\Noselect")) {
      session.selected = undefined
      return write(session, `${tag} NO no such mailbox`)
    }
    session.selected = { path: decodedPath, readOnly, seen: [...box.messages] }
    write(session, "* FLAGS (\\Seen \\Draft \\Flagged)")
    write(session, "* OK [PERMANENTFLAGS (\\Seen \\Flagged)] flags")
    write(session, `* ${box.messages.length} EXISTS`)
    write(session, `* OK [UIDVALIDITY ${box.uidValidity}] UIDs valid`)
    write(session, `* OK [UIDNEXT ${box.uidNext}] next`)
    write(
      session,
      `${tag} OK [${readOnly ? "READ-ONLY" : "READ-WRITE"}] selected`
    )
  }

  function command(session: Session, line: string) {
    const [tag = "", verb = "", ...rest] = tokens(line)
    let name = verb.toUpperCase()
    let args = rest
    if (name === "UID") {
      name = `UID ${(rest[0] ?? "").toUpperCase()}`
      args = rest.slice(1)
    }
    const recorded =
      name === "LOGIN"
        ? "LOGIN <redacted>"
        : `${name} ${line
            .split(" ")
            .slice(name.startsWith("UID ") ? 3 : 2)
            .join(" ")}`.trim()
    fake.imapCommands.push(recorded)
    const mishap = options.mishap?.(recorded)
    if (mishap === "drop-before") return session.socket.destroy()
    if (typeof mishap === "object") return fail(session, tag, mishap.no)
    if (mishap === "drop-after") {
      session.muted = true
      run(session, line, tag, name, args, mishap)
      return session.socket.destroy()
    }
    return run(session, line, tag, name, args, mishap)
  }

  function run(
    session: Session,
    line: string,
    tag: string,
    name: string,
    args: string[],
    mishap: Mishap | undefined
  ) {
    const capabilities = capabilitiesFor(session)
    if (name === "CAPABILITY") {
      write(session, `* CAPABILITY ${capabilities}`)
      return write(session, `${tag} OK CAPABILITY completed`)
    }
    if (name === "STARTTLS") {
      const material = options.starttls
      if (material === undefined || session.upgraded)
        return write(session, `${tag} BAD STARTTLS not available`)
      session.buffer = Buffer.alloc(0)
      startTls(
        session.socket,
        `${tag} OK Begin TLS negotiation now`,
        material,
        (chunk) => receive(session, chunk),
        (secure) => {
          session.socket = secure
          session.upgraded = true
        }
      )
      return
    }
    if (name === "LOGIN" && options.starttls !== undefined && !session.upgraded)
      return write(session, `${tag} NO [PRIVACYREQUIRED] use STARTTLS first`)
    if (name === "LOGIN") {
      if (args[0] === options.username && args[1] === options.password) {
        session.authenticated = true
        return write(
          session,
          `${tag} OK [CAPABILITY ${capabilities}] LOGIN completed`
        )
      }
      return write(
        session,
        `${tag} NO [AUTHENTICATIONFAILED] invalid credentials`
      )
    }
    if (name === "LOGOUT") {
      write(session, "* BYE logging out")
      write(session, `${tag} OK LOGOUT completed`)
      session.socket.end()
      return
    }
    if (name === "NOOP") {
      flush(session)
      return write(session, `${tag} OK NOOP completed`)
    }
    if (!session.authenticated) return write(session, `${tag} BAD log in first`)
    if (name === "LIST" && args[1] === "") {
      // The hierarchy delimiter request (RFC 3501 6.3.8).
      write(session, '* LIST (\\Noselect) "/" ""')
      return write(session, `${tag} OK LIST completed`)
    }
    if (name === "LIST" || name === "LSUB") {
      for (const [path, box] of fake.mailboxes) {
        const flags = [...(box.listFlags ?? []), "\\HasNoChildren"]
        write(
          session,
          `* ${name} (${flags.join(" ")}) "/" ${quote(encodeMailboxPath(path))}`
        )
      }
      return write(session, `${tag} OK ${name} completed`)
    }
    if (name === "STATUS") {
      const box = fake.mailboxes.get(decodeMailboxPath(args[0] ?? ""))
      if (box === undefined) return write(session, `${tag} NO no such mailbox`)
      write(
        session,
        `* STATUS ${quote(args[0] ?? "")} (UIDVALIDITY ${box.uidValidity} UIDNEXT ${box.uidNext} MESSAGES ${box.messages.length})`
      )
      return write(session, `${tag} OK STATUS completed`)
    }
    if (name === "SELECT" || name === "EXAMINE") {
      return select(session, tag, args[0] ?? "", name === "EXAMINE")
    }
    if (name === "UID FETCH" || name === "FETCH") {
      const places = name === "FETCH"
      if (options.fetchDelayMs === undefined)
        return fetch(session, tag, args, places)
      setTimeout(() => fetch(session, tag, args, places), options.fetchDelayMs)
      return
    }
    if (name === "UID SEARCH") return search(session, tag, args)
    if (name === "UID MOVE" || name === "UID COPY")
      return transfer(session, tag, args, name === "UID MOVE", mishap)
    if (name === "UID STORE") return store(session, tag, args)
    if (name === "CREATE")
      return create(session, tag, decodeMailboxPath(args[0] ?? ""))
    if (name === "SUBSCRIBE")
      return write(session, `${tag} OK SUBSCRIBE completed`)
    if (name === "APPEND") {
      const size = /\{(\d+)\}$/.exec(line)
      const box = args[0] ?? ""
      if (size === null || !fake.mailboxes.has(box)) {
        return write(session, `${tag} NO [TRYCREATE] cannot append`)
      }
      const flags = (args[1] ?? "").startsWith("(")
        ? (args[1] ?? "")
            .replace(/^\(|\)$/g, "")
            .split(" ")
            .filter((flag) => flag !== "")
        : []
      session.literal = { tag, box, flags, size: Number(size[1]) }
      return write(session, "+ Ready for literal data")
    }
    write(session, `${tag} BAD unsupported command`)
  }

  function drain(session: Session) {
    for (;;) {
      if (session.literal !== undefined) {
        const pending = session.literal
        // The literal, then the CRLF that ends the APPEND command line.
        if (session.buffer.length < pending.size + 2) return
        const raw = Buffer.from(session.buffer.subarray(0, pending.size))
        session.buffer = session.buffer.subarray(pending.size + 2)
        session.literal = undefined
        const box = fake.mailboxes.get(pending.box)
        if (box === undefined) return
        box.messages.push({ uid: box.uidNext, raw, flags: pending.flags })
        write(
          session,
          `${pending.tag} OK [APPENDUID ${box.uidValidity} ${box.uidNext}] APPEND completed`
        )
        box.uidNext += 1
        continue
      }
      const end = session.buffer.indexOf(CRLF)
      if (end === -1) return
      const line = session.buffer.subarray(0, end).toString("utf8")
      session.buffer = session.buffer.subarray(end + 2)
      fake.imapLines.push(line)
      command(session, line)
    }
  }

  function receive(session: Session, chunk: Buffer) {
    session.buffer = Buffer.concat([session.buffer, chunk])
    // One write for all that a command answers: a line each is a system call and a packet each.
    const { socket } = session
    socket.cork()
    drain(session)
    socket.uncork()
  }

  return transportServer(options, (socket) => {
    const session: Session = {
      socket,
      buffer: Buffer.alloc(0),
      authenticated: false,
      muted: false,
      upgraded: false,
    }
    socket.on("error", () => undefined)
    // Many short lines each way: without this every command waits for a delayed ACK.
    socket.setNoDelay(true)
    fake.imapSessions.open += 1
    fake.imapSessions.peak = Math.max(
      fake.imapSessions.peak,
      fake.imapSessions.open
    )
    socket.on("close", () => {
      fake.imapSessions.open -= 1
    })
    socket.on("data", (chunk: Buffer) => receive(session, chunk))
    write(session, "* OK Fake Bridge IMAP ready")
  })
}

function smtpServer(fake: FakeState, options: FakeBridgeOptions): Server {
  return transportServer(options, (plain) => {
    let socket: Socket = plain
    let upgraded = false
    let buffer = ""
    let data: string[] | undefined
    let from = ""
    let to: string[] = []
    let authLogin: "user" | "pass" | undefined
    let user = ""
    const reply = (line: string) => socket.write(`${line}${CRLF}`)
    const check = (name: string, pass: string) => {
      reply(
        name === options.username && pass === options.password
          ? "235 2.7.0 authenticated"
          : "535 5.7.8 invalid credentials"
      )
    }
    const tlsPending = () => options.starttls !== undefined && !upgraded
    socket.on("error", () => undefined)
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8")
      for (;;) {
        const end = buffer.indexOf(CRLF)
        if (end === -1) return
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        fake.smtpLines.push(line)
        if (data !== undefined) {
          if (line === ".") {
            if (options.afterData === "refuse") {
              data = undefined
              reply("554 5.6.0 message refused")
              continue
            }
            fake.sent.push({ from, to, data: data.join(CRLF) })
            data = undefined
            if (options.afterData === "drop") {
              socket.destroy()
              return
            }
            reply("250 2.0.0 queued")
          } else {
            data.push(line.startsWith("..") ? line.slice(1) : line)
          }
          continue
        }
        if (authLogin !== undefined) {
          const decoded = Buffer.from(line, "base64").toString("utf8")
          if (authLogin === "user") {
            user = decoded
            authLogin = "pass"
            reply("334 UGFzc3dvcmQ6")
          } else {
            authLogin = undefined
            check(user, decoded)
          }
          continue
        }
        const verb = line.split(" ")[0]?.toUpperCase() ?? ""
        fake.smtpCommands.push(
          verb === "AUTH" ? `AUTH ${line.split(" ")[1] ?? ""} <redacted>` : line
        )
        if (verb === "EHLO" || verb === "HELO") {
          reply("250-fake-bridge")
          reply(tlsPending() ? "250-STARTTLS" : "250-AUTH PLAIN LOGIN")
          reply("250 8BITMIME")
        } else if (verb === "STARTTLS" && options.starttls !== undefined) {
          if (upgraded) {
            reply("503 5.5.1 already using TLS")
            continue
          }
          buffer = ""
          from = ""
          to = []
          startTls(
            socket,
            "220 2.0.0 ready to start TLS",
            options.starttls,
            onData,
            (secure) => {
              socket = secure
              upgraded = true
            }
          )
          return
        } else if (verb === "AUTH" && tlsPending()) {
          reply("530 5.7.0 must issue STARTTLS first")
        } else if (verb === "AUTH" && /^AUTH PLAIN /i.test(line)) {
          const [, name = "", pass = ""] = Buffer.from(line.slice(11), "base64")
            .toString("utf8")
            .split("\0")
          check(name, pass)
        } else if (verb === "AUTH" && /^AUTH LOGIN/i.test(line)) {
          authLogin = "user"
          reply("334 VXNlcm5hbWU6")
        } else if (verb === "MAIL") {
          from = /<([^>]*)>/.exec(line)?.[1] ?? ""
          to = []
          reply("250 2.1.0 ok")
        } else if (verb === "RCPT") {
          const recipient = /<([^>]*)>/.exec(line)?.[1] ?? ""
          if (options.refuseRecipients?.includes(recipient) === true) {
            reply("550 5.1.1 no such user")
            continue
          }
          to.push(recipient)
          reply("250 2.1.5 ok")
        } else if (verb === "DATA") {
          data = []
          reply("354 end with <CRLF>.<CRLF>")
        } else if (verb === "RSET" || verb === "NOOP") {
          reply("250 2.0.0 ok")
        } else if (verb === "QUIT") {
          reply("221 2.0.0 bye")
          socket.end()
        } else {
          reply("502 5.5.2 unsupported")
        }
      }
    }
    socket.on("data", onData)
    reply("220 fake-bridge ESMTP")
  })
}

function listenOn(server: Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, () => {
      const address: AddressInfo | string | null = server.address()
      resolve(
        typeof address === "object" && address !== null ? address.port : port
      )
    })
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve())
  })
}

/** Where Proton has a message; what a test put into the mailboxes counts as in step with it. */
function whereAtProton(
  fake: Pick<FakeState, "proton" | "mailboxes">,
  raw: Buffer
): Set<string> {
  const known = fake.proton.get(raw)
  if (known !== undefined) return known
  const where = new Set<string>()
  for (const [path, box] of fake.mailboxes)
    if (box.messages.some((message) => message.raw === raw)) where.add(path)
  fake.proton.set(raw, where)
  return where
}

/** A label is added; a folder or system mailbox takes the place of the one before. */
function labelAtProton(
  fake: Pick<FakeState, "proton" | "mailboxes">,
  raw: Buffer,
  to: string
) {
  const where = whereAtProton(fake, raw)
  if (!isLabel(to))
    for (const path of [...where]) if (!isLabel(path)) where.delete(path)
  where.add(to)
}

function catchUp(fake: Pick<FakeState, "proton" | "mailboxes">) {
  const known = new Map<Buffer, FakeMessage>()
  for (const box of fake.mailboxes.values())
    for (const message of box.messages) known.set(message.raw, message)
  for (const [path, box] of fake.mailboxes) {
    box.messages = box.messages.filter(
      ({ raw }) => fake.proton.get(raw)?.has(path) !== false
    )
    const has = new Set(box.messages.map(({ raw }) => raw))
    for (const [raw, where] of fake.proton) {
      const message = known.get(raw)
      if (!where.has(path) || has.has(raw) || message === undefined) continue
      box.messages.push({ ...message, uid: box.uidNext })
      box.uidNext += 1
    }
  }
}

/** Starts the fake IMAP and SMTP listeners. */
export async function startFakeBridge(
  options: FakeBridgeOptions
): Promise<FakeBridge> {
  const host = options.host ?? "127.0.0.1"
  const state: FakeState = {
    mailboxes: new Map(
      Object.entries(
        options.mailboxes ?? {
          INBOX: emptyMailbox(1700000001),
          Drafts: emptyMailbox(1700000002),
          Trash: emptyMailbox(1700000003),
        }
      )
    ),
    imapCommands: [],
    smtpCommands: [],
    imapLines: [],
    smtpLines: [],
    sent: [],
    imapSessions: { open: 0, peak: 0 },
    fetched: { count: 0 },
    proton: new Map(),
    takenOutFirst: [],
  }
  const sockets = new Set<Socket>()
  const track = (server: Server) => {
    server.on("connection", (socket: Socket) => {
      sockets.add(socket)
      socket.on("close", () => sockets.delete(socket))
    })
    return server
  }
  const imap = track(imapServer(state, options))
  const smtp = track(smtpServer(state, options))
  return {
    ...state,
    news: () => catchUp(state),
    owner: {
      move: (raw, to) => {
        labelAtProton(state, raw, to)
        catchUp(state)
      },
      label: (raw, label, on) => {
        if (on) labelAtProton(state, raw, label)
        else whereAtProton(state, raw).delete(label)
        catchUp(state)
      },
    },
    host,
    imapPort: await listenOn(imap, host, options.imapPort ?? 0),
    smtpPort: await listenOn(smtp, host, options.smtpPort ?? 0),
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await Promise.all([closeServer(imap), closeServer(smtp)])
    },
  }
}

/** A loopback port nothing listens on: bound once, then released. */
export async function closedPort(host = "127.0.0.1"): Promise<number> {
  const server = createServer()
  const port = await listenOn(server, host, 0)
  await closeServer(server)
  return port
}
