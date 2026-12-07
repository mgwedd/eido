// What `.github/workflows/plane-live.yml` runs on a macOS runner, one subcommand per step (#1093).
// Usage (root, from the checkout): sudo "$NODE" scripts/ci-plane-live.ts <command> [flags]
//   guard                       the runner's own network still resolves and connects
//   snapshot                    print the plane's observable state, one line per fact
//   diff <a> <b>                two snapshots must hold the same lines (idempotency)
//   verify <part>               users | modes | sockets | acl | pf | launchd | syntax | egress-live
//                               | parser | parser-sandbox | keychain-default | gate-start | removed
//                               `gate-start --passphrase-stdin` reads the generated passphrase from
//                               stdin and fails if it appears in a log, a plist or a process listing
//   seed                        write the databases and a blob the denied-action and backup steps use
//   keychain                    create and unlock the gate keychain the isolation script reads
//   stand-ins                   listen on the plane's sockets and ports until killed (the real
//                               daemons need a keychain passphrase the VM does not have)
//   denied                      the denied actions of docs `infra/plane-split.md`, Verify step 6
//   backup-owners <restoreDir>  a restored backup keeps each file's owner and mode (#782)
//   resolve <host>              print one public IPv4 address for a host name
// Every check prints `PASS|FAIL|SKIP|INFO <name>: <detail>` and each part ends with a `RESULT`
// line; a failed check does not stop the part, so one run shows every problem. The command exits 1
// if any check failed. Expected names, ids and modes are written out here as literals from
// `infra/plane-split.md`, not read from the layout code the plane is built with: the check must
// disagree when the layout code is wrong.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  chownSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { lookup } from "node:dns/promises"
import { connect, createServer, type Server } from "node:net"
import { DatabaseSync } from "node:sqlite"
import { parseArgs } from "node:util"
import {
  INFERENCE_SOCKET_DIR_NAME,
  INFERENCE_SOCKET_NAME,
} from "../infra/host/inference-socket.ts"
import {
  SUPERVISOR_DIR_NAME,
  SUPERVISOR_SOCKET_NAME,
} from "../infra/stack/config.ts"

export const ROOT = "/Library/Application Support/Eido"
export const LOGS = "/Library/Logs/Eido"
const DAEMON_DIR = "/Library/LaunchDaemons"
const PF_ANCHOR = "com.apple/eido.plane"
const EGRESS_ANCHOR = "com.apple/eido.egress"
const EGRESS_TABLE = "eido_egress"
export const LABELS = ["pf", "egress", "gate", "parser", "core"].map(
  (name) => `com.eido.plane.${name}`
)

export type Status = "PASS" | "FAIL" | "SKIP" | "INFO"
export type Check = { name: string; status: Status; detail: string }

const pass = (name: string, detail = ""): Check => ({
  name,
  status: "PASS",
  detail,
})
const fail = (name: string, detail: string): Check => ({
  name,
  status: "FAIL",
  detail,
})

export function formatCheck(check: Check): string {
  return `${check.status} ${check.name}${check.detail === "" ? "" : `: ${check.detail}`}`
}

/** One `RESULT <part> PASS|FAIL` line over a part's checks. */
export function resultLine(part: string, checks: readonly Check[]): string {
  return `RESULT ${part} ${checks.some((c) => c.status === "FAIL") ? "FAIL" : "PASS"}`
}

// ---------------------------------------------------------------------------------------------
// Ids, users and groups

export type PlaneIds = {
  gate: number
  data: number
  ipcGid: number
  parse: number
}

/** The ids the plane takes from its first id: gate, data, the shared ipc group, parser. */
export function planeIds(firstId: number): PlaneIds {
  return {
    gate: firstId,
    data: firstId + 1,
    ipcGid: firstId + 2,
    parse: firstId + 3,
  }
}

/** `Key: value` lines from `dscl -read`. A value dscl puts on the next line is joined. */
export function parseDscl(text: string): Map<string, string> {
  const out = new Map<string, string>()
  let key: string | undefined
  for (const line of text.split("\n")) {
    const m = /^([A-Za-z][A-Za-z0-9]*):\s?(.*)$/.exec(line)
    if (m?.[1] !== undefined) {
      key = m[1]
      out.set(key, (m[2] ?? "").trim())
    } else if (key !== undefined && /^\s+\S/.test(line)) {
      out.set(key, `${out.get(key) ?? ""} ${line.trim()}`.trim())
    }
  }
  return out
}

export type AccountFacts = {
  user: Record<string, Map<string, string>>
  groups: Record<string, Map<string, string>>
  /** Members of the `admin` group. */
  admins: readonly string[]
}

export function judgeUsers(facts: AccountFacts, ids: PlaneIds): Check[] {
  const checks: Check[] = []
  const users = [
    ["_eidogate", ids.gate],
    ["_eidodata", ids.data],
    ["_eidoparse", ids.parse],
  ] as const
  for (const [name, id] of users) {
    const rec = facts.user[name]
    const uid = rec?.get("UniqueID")
    const gid = rec?.get("PrimaryGroupID")
    checks.push(
      uid === String(id) && gid === String(id)
        ? pass(`user ${name}`, `uid=gid=${String(id)}`)
        : fail(
            `user ${name}`,
            `want uid=gid=${String(id)}, got uid=${uid ?? "missing"} gid=${gid ?? "missing"}`
          )
    )
  }
  const ipc = facts.groups["_eidoipc"]
  const ipcGid = ipc?.get("PrimaryGroupID")
  checks.push(
    ipcGid === String(ids.ipcGid)
      ? pass("group _eidoipc", `gid=${String(ids.ipcGid)}`)
      : fail(
          "group _eidoipc",
          `want gid=${String(ids.ipcGid)}, got ${ipcGid ?? "missing"}`
        )
  )
  const members = (ipc?.get("GroupMembership") ?? "")
    .split(/\s+/)
    .filter((m) => m !== "")
    .sort()
    .join(" ")
  checks.push(
    members === "_eidodata _eidogate"
      ? pass("group _eidoipc members", members)
      : fail(
          "group _eidoipc members",
          `want exactly "_eidodata _eidogate", got "${members}"`
        )
  )
  const admin = ["_eidogate", "_eidodata", "_eidoparse"].filter((u) =>
    facts.admins.includes(u)
  )
  checks.push(
    admin.length === 0
      ? pass("service users are not admins")
      : fail("service users are not admins", `in admin: ${admin.join(" ")}`)
  )
  const parseGroups = ["_eidogate", "_eidodata", "_eidoipc"].filter((g) =>
    (facts.groups[g]?.get("GroupMembership") ?? "")
      .split(/\s+/)
      .includes("_eidoparse")
  )
  checks.push(
    parseGroups.length === 0
      ? pass("_eidoparse is in no gate or data group")
      : fail(
          "_eidoparse is in no gate or data group",
          `member of ${parseGroups.join(" ")}`
        )
  )
  return checks
}

// ---------------------------------------------------------------------------------------------
// Owners and modes

/** The format `stat` prints one fact line with: path, owner, group, octal mode, file type. */
export const STAT_FORMAT = "%N|%Su|%Sg|%Lp|%HT"

export type ExpectedMode = {
  path: string
  owner: string
  group: string
  mode: string
  type: "Directory" | "Regular File" | "Socket"
  /** A group is not checked when absent (a socket's group is whatever its listener took). */
  anyGroup?: boolean
}

export type StatFact = {
  path: string
  owner: string
  group: string
  mode: string
  type: string
}

export function parseStat(text: string): Map<string, StatFact> {
  const out = new Map<string, StatFact>()
  for (const line of text.split("\n")) {
    const parts = line.split("|")
    if (parts.length !== 5) continue
    const [path, owner, group, mode, type] = parts as [
      string,
      string,
      string,
      string,
      string,
    ]
    out.set(path, { path, owner, group, mode, type })
  }
  return out
}

export function judgeModes(
  expected: readonly ExpectedMode[],
  actual: ReadonlyMap<string, StatFact>
): Check[] {
  return expected.map((want) => {
    const got = actual.get(want.path)
    if (got === undefined) return fail(want.path, "missing")
    const wrong: string[] = []
    if (got.owner !== want.owner)
      wrong.push(`owner ${got.owner}, want ${want.owner}`)
    if (want.anyGroup !== true && got.group !== want.group)
      wrong.push(`group ${got.group}, want ${want.group}`)
    if (got.mode !== want.mode)
      wrong.push(`mode ${got.mode}, want ${want.mode}`)
    if (got.type !== want.type)
      wrong.push(`type ${got.type}, want ${want.type}`)
    return wrong.length === 0
      ? pass(
          want.path,
          `${want.owner}:${want.anyGroup === true ? "*" : want.group} ${want.mode}`
        )
      : fail(want.path, wrong.join("; "))
  })
}

const dirMode = (
  path: string,
  owner: string,
  group: string,
  mode: string
): ExpectedMode => ({ path, owner, group, mode, type: "Directory" })

/** The plane's directories and policy files, as `infra/plane-split.md` "Ownership and modes". */
export function layoutModes(): ExpectedMode[] {
  const file = (name: string): ExpectedMode => ({
    path: `${ROOT}/policy/${name}`,
    owner: "root",
    group: "wheel",
    mode: "644",
    type: "Regular File",
  })
  return [
    dirMode(ROOT, "root", "wheel", "755"),
    dirMode(`${ROOT}/home`, "root", "wheel", "755"),
    dirMode(`${ROOT}/policy`, "root", "wheel", "755"),
    dirMode(`${ROOT}/app`, "root", "wheel", "755"),
    dirMode(`${ROOT}/home/gate`, "_eidogate", "_eidogate", "700"),
    dirMode(`${ROOT}/home/gate/Library`, "_eidogate", "_eidogate", "700"),
    dirMode(
      `${ROOT}/home/gate/Library/Keychains`,
      "_eidogate",
      "_eidogate",
      "700"
    ),
    dirMode(
      `${ROOT}/home/gate/Library/Keychains/eido`,
      "_eidogate",
      "_eidogate",
      "700"
    ),
    dirMode(`${ROOT}/home/data`, "_eidodata", "_eidodata", "700"),
    dirMode(`${ROOT}/gate`, "_eidogate", "_eidogate", "700"),
    dirMode(`${ROOT}/data`, "_eidodata", "_eidodata", "700"),
    dirMode(`${ROOT}/run`, "_eidogate", "_eidoipc", "750"),
    dirMode(`${ROOT}/home/parser`, "_eidoparse", "_eidoparse", "700"),
    dirMode(`${ROOT}/parser`, "_eidoparse", "_eidoparse", "700"),
    dirMode(`${ROOT}/parser-run`, "_eidoparse", "_eidodata", "750"),
    dirMode(`${LOGS}/parser`, "_eidoparse", "admin", "750"),
    dirMode(`${LOGS}/gate`, "root", "admin", "750"),
    dirMode(`${LOGS}/data`, "_eidodata", "admin", "750"),
    file("core.sb"),
    file("parser.sb"),
    file("eido-plane.pf"),
    file("eido-egress.pf"),
    file("eido-egress.hosts"),
  ]
}

/** The listeners the stand-ins create, once they run. */
export function socketModes(): ExpectedMode[] {
  return [
    {
      path: `${ROOT}/run/gate-data-plane.sock`,
      owner: "_eidogate",
      group: "_eidoipc",
      mode: "660",
      type: "Socket",
    },
    {
      path: `${ROOT}/run/gate-control.sock`,
      owner: "_eidogate",
      group: "_eidoipc",
      mode: "600",
      type: "Socket",
      anyGroup: true,
    },
    {
      path: `${ROOT}/parser-run/parser.sock`,
      owner: "_eidoparse",
      group: "_eidodata",
      mode: "660",
      type: "Socket",
    },
  ]
}

/**
 * The helper's inference socket directory and socket under the owner's stack run dir (#1069):
 * both the owner's, the directory 0700, the socket the helper's fresh 0600. The socket is listed
 * only once it exists.
 */
export function inferenceModes(
  stackDir: string,
  owner: string,
  group: string,
  withSocket: boolean
): ExpectedMode[] {
  return [
    dirMode(inferenceDirPath(stackDir), owner, group, "700"),
    ...(withSocket
      ? [
          {
            path: inferenceSocketPath(stackDir),
            owner,
            group,
            mode: "600",
            type: "Socket",
          } satisfies ExpectedMode,
        ]
      : []),
  ]
}

/** What a restored backup holds, under the restore directory (#782). */
export function restoredModes(
  restoreDir: string,
  blobHash: string
): ExpectedMode[] {
  const base = `${restoreDir}${ROOT}`
  const bucket = blobHash.slice(0, 2)
  return [
    {
      path: `${base}/backup/staging/eido-control.db`,
      owner: "_eidogate",
      group: "_eidogate",
      mode: "600",
      type: "Regular File",
    },
    {
      path: `${base}/backup/staging/eido-data.db`,
      owner: "_eidodata",
      group: "_eidodata",
      mode: "600",
      type: "Regular File",
    },
    dirMode(`${base}/data/blobs/${bucket}`, "_eidodata", "_eidodata", "700"),
    {
      path: `${base}/data/blobs/${bucket}/${blobHash}`,
      owner: "_eidodata",
      group: "_eidodata",
      mode: "600",
      type: "Regular File",
    },
  ]
}

// ---------------------------------------------------------------------------------------------
// ACLs on the owner's stack dir (the supervisor socket, #811)

export type Ace = {
  who: string
  kind: "user" | "group"
  verdict: string
  rights: string[]
  inherited: boolean
}

/** ACEs from `ls -led`: lines like ` 0: user:_eidogate allow search`. */
export function parseAces(text: string): Ace[] {
  const out: Ace[] = []
  for (const line of text.split("\n")) {
    const m =
      /^\s*\d+:\s+(user|group):(\S+)\s+(?:(inherited)\s+)?(allow|deny)\s+(\S+)\s*$/.exec(
        line
      )
    if (m === null) continue
    out.push({
      kind: m[1] === "group" ? "group" : "user",
      who: m[2] ?? "",
      inherited: m[3] === "inherited",
      verdict: m[4] ?? "",
      rights: (m[5] ?? "").split(","),
    })
  }
  return out
}

export type AclFacts = {
  /** Home, `Library`, `Application Support`, the stack dir and its `run` dir, in order. */
  ancestors: ReadonlyMap<string, Ace[]>
  supervisorDir: { path: string; aces: Ace[] }
  /** Absent when the supervisor socket does not exist yet. */
  socket?: { path: string; aces: Ace[] }
  /**
   * The helper's inference socket directory (#1069), present when the plan includes the session
   * bridge. Its socket is absent until the stand-in (or the real helper) has created it.
   */
  inference?: {
    dir: { path: string; aces: Ace[] }
    socket?: { path: string; aces: Ace[] }
  }
}

const GATE = "_eidogate"
const DATA = "_eidodata"

export function judgeAcl(facts: AclFacts): Check[] {
  const checks: Check[] = []
  for (const [path, aces] of facts.ancestors) {
    const gate = aces.filter((a) => a.who === GATE)
    const search = gate.some(
      (a) =>
        a.verdict === "allow" &&
        a.rights.includes("search") &&
        !a.rights.includes("file_inherit") &&
        !a.rights.includes("directory_inherit")
    )
    checks.push(
      search
        ? pass(`acl ${path}`, "_eidogate may search, and nothing is inherited")
        : fail(
            `acl ${path}`,
            `want an ACE "_eidogate allow search" with no inheritance, got ${JSON.stringify(gate)}`
          )
    )
  }
  const sup = facts.supervisorDir
  const inherit = sup.aces.filter(
    (a) =>
      a.who === GATE &&
      a.verdict === "allow" &&
      a.rights.includes("file_inherit") &&
      a.rights.includes("only_inherit")
  )
  checks.push(
    inherit.length === 1
      ? pass(
          `acl ${sup.path}`,
          "exactly one inheriting ACE for _eidogate (not duplicated by a second apply)"
        )
      : fail(
          `acl ${sup.path}`,
          `want exactly one file_inherit,only_inherit ACE for _eidogate, got ${String(inherit.length)}`
        )
  )
  checks.push(
    sup.aces.some(
      (a) =>
        a.who === GATE &&
        a.verdict === "allow" &&
        a.rights.includes("search") &&
        !a.rights.includes("file_inherit")
    )
      ? pass(`acl ${sup.path} search`, "_eidogate may search the directory")
      : fail(
          `acl ${sup.path} search`,
          "no non-inheriting search ACE for _eidogate"
        )
  )
  // With the inference directory, the data user holds a traversal-only entry on each ancestor,
  // the gate's own shape (#1069); anywhere else, and anything more, is a failure here.
  const dataSearchOnly = (a: Ace) =>
    a.who === DATA && isSearchOnly(a) && facts.inference !== undefined
  const every = [
    ...[...facts.ancestors.values()].flat().filter((a) => !dataSearchOnly(a)),
    ...sup.aces,
    ...(facts.socket?.aces ?? []),
  ]
  const others = every.filter((a) =>
    ["_eidodata", "_eidoparse", "_eidoipc"].includes(a.who)
  )
  checks.push(
    others.length === 0
      ? pass(
          "acl names only _eidogate",
          "no ACE for the data user, parser or ipc group"
        )
      : fail(
          "acl names only _eidogate",
          `ACEs for ${others.map((a) => a.who).join(" ")}`
        )
  )
  if (facts.socket !== undefined) {
    checks.push(
      facts.socket.aces.some((a) => a.who === GATE && a.verdict === "allow")
        ? pass(
            `acl ${facts.socket.path}`,
            "the socket inherited an allow ACE for _eidogate"
          )
        : fail(
            `acl ${facts.socket.path}`,
            "the socket has no allow ACE for _eidogate: the inheriting ACE did not reach it"
          )
    )
  }
  if (facts.inference !== undefined)
    checks.push(...judgeInferenceAcl(facts.ancestors, facts.inference))
  return checks
}

/** An allow entry for search alone: any inheritance flag would be a second right in the list. */
const isSearchOnly = (a: Ace): boolean =>
  a.verdict === "allow" && a.rights.length === 1 && a.rights[0] === "search"

/**
 * The inference socket directory's ACL (#1069), the mirror of the supervisor's for the data user:
 * a traversal entry on each ancestor, one inheriting entry on the directory, and no entry for the
 * gate user, the parser or the ipc group on the directory or the socket. The inherited entry is
 * what lets the data user reach the socket the helper makes afresh at every start.
 */
function judgeInferenceAcl(
  ancestors: ReadonlyMap<string, Ace[]>,
  inference: NonNullable<AclFacts["inference"]>
): Check[] {
  const checks: Check[] = []
  for (const [path, aces] of ancestors) {
    const mine = aces.filter((a) => a.who === DATA)
    checks.push(
      mine.some(isSearchOnly)
        ? pass(
            `acl ${path} data search`,
            "_eidodata may search, and only search"
          )
        : fail(
            `acl ${path} data search`,
            `want an ACE "_eidodata allow search" with no inheritance, got ${JSON.stringify(mine)}`
          )
    )
  }
  const { dir, socket } = inference
  const inherit = dir.aces.filter(
    (a) =>
      a.who === DATA &&
      a.verdict === "allow" &&
      a.rights.includes("file_inherit") &&
      a.rights.includes("only_inherit")
  )
  checks.push(
    inherit.length === 1
      ? pass(
          `acl ${dir.path}`,
          "exactly one inheriting ACE for _eidodata (not duplicated by a second apply)"
        )
      : fail(
          `acl ${dir.path}`,
          `want exactly one file_inherit,only_inherit ACE for _eidodata, got ${String(inherit.length)}`
        )
  )
  checks.push(
    dir.aces.some(
      (a) =>
        a.who === DATA &&
        a.verdict === "allow" &&
        a.rights.includes("search") &&
        !a.rights.includes("file_inherit")
    )
      ? pass(`acl ${dir.path} search`, "_eidodata may search the directory")
      : fail(
          `acl ${dir.path} search`,
          "no non-inheriting search ACE for _eidodata"
        )
  )
  const strangers = [...dir.aces, ...(socket?.aces ?? [])].filter(
    (a) => a.who !== DATA
  )
  checks.push(
    strangers.length === 0
      ? pass(
          `acl ${dir.path} names only _eidodata`,
          "no ACE for the gate user, parser or ipc group"
        )
      : fail(
          `acl ${dir.path} names only _eidodata`,
          `ACEs for ${strangers.map((a) => a.who).join(" ")}`
        )
  )
  if (socket !== undefined)
    checks.push(
      socket.aces.some((a) => a.who === DATA && a.verdict === "allow")
        ? pass(
            `acl ${socket.path}`,
            "the socket inherited an allow ACE for _eidodata"
          )
        : fail(
            `acl ${socket.path}`,
            "the socket has no allow ACE for _eidodata: the inheriting ACE did not reach it"
          )
    )
  return checks
}

// ---------------------------------------------------------------------------------------------
// pf anchor rules

/** `pfctl -sr` writes `user = 452` in normal form; accept `user 452` and `user = 452`. */
function ruleFor(rules: string, uid: number, ...needles: RegExp[]): boolean {
  return rules
    .split("\n")
    .some(
      (line) =>
        new RegExp(`\\buser\\s*=?\\s*${String(uid)}\\b`).test(line) &&
        needles.every((n) => n.test(line))
    )
}

export function judgePf(
  rules: string,
  ids: PlaneIds,
  ports: { egress: number; llama: number }
): Check[] {
  const data = ids.data
  const parse = ids.parse
  const check = (name: string, ok: boolean): Check =>
    ok
      ? pass(`pf ${name}`)
      : fail(`pf ${name}`, "no such rule in the loaded anchor")
  return [
    check(
      `data user ${String(data)} may open loopback ${String(ports.egress)}`,
      ruleFor(
        rules,
        data,
        /\bpass\b/,
        new RegExp(`\\b${String(ports.egress)}\\b`)
      )
    ),
    check(
      `data user ${String(data)} may open loopback ${String(ports.llama)}`,
      ruleFor(
        rules,
        data,
        /\bpass\b/,
        new RegExp(`\\b${String(ports.llama)}\\b`)
      )
    ),
    check(
      `data user ${String(data)} tcp is blocked`,
      ruleFor(rules, data, /\bblock\b/, /\btcp\b/)
    ),
    check(
      `data user ${String(data)} udp is blocked`,
      ruleFor(rules, data, /\bblock\b/, /\budp\b/)
    ),
    check(
      `parser ${String(parse)} tcp is blocked`,
      ruleFor(rules, parse, /\bblock\b/) && !ruleFor(rules, parse, /\bpass\b/)
    ),
  ]
}

export function judgeEgress(rules: string, gateUid: number): Check[] {
  const check = (name: string, ok: boolean): Check =>
    ok ? pass(`pf egress ${name}`) : fail(`pf egress ${name}`, "no such rule")
  return [
    check(
      "gate may open tcp 443 to the table",
      ruleFor(rules, gateUid, /\bpass\b/, new RegExp(EGRESS_TABLE), /\b443\b/)
    ),
    check(
      "gate tcp is otherwise blocked",
      ruleFor(rules, gateUid, /\bblock\b/, /\btcp\b/)
    ),
    check(
      "gate udp is blocked",
      ruleFor(rules, gateUid, /\bblock\b/, /\budp\b/)
    ),
  ]
}

// ---------------------------------------------------------------------------------------------
// launchd

/** `launchctl print` prints `username = <name>` for a job that runs as another user. */
export function judgeLaunchd(
  loaded: Readonly<Record<string, string | undefined>>
): Check[] {
  const wantUser: Record<string, string | undefined> = {
    "com.eido.plane.parser": "_eidoparse",
    "com.eido.plane.core": "_eidodata",
  }
  const checks: Check[] = []
  for (const label of LABELS) {
    const text = loaded[label]
    if (text === undefined) {
      checks.push(fail(`launchd ${label}`, "not loaded in the system domain"))
      continue
    }
    const want = wantUser[label]
    if (want === undefined) {
      checks.push(pass(`launchd ${label}`, "loaded"))
      continue
    }
    const m = /^\s*username = (\S+)\s*$/m.exec(text)
    checks.push(
      m?.[1] === want
        ? pass(`launchd ${label}`, `loaded, runs as ${want}`)
        : fail(
            `launchd ${label}`,
            `want username = ${want}, got ${m?.[1] ?? "no username line"}`
          )
    )
  }
  return checks
}

// ---------------------------------------------------------------------------------------------
// Idempotency

/** Lines present in only one snapshot, `-` for the first and `+` for the second. */
export function diffSnapshots(a: string, b: string): string[] {
  const lines = (s: string) =>
    new Set(s.split("\n").filter((l) => l.trim() !== ""))
  const first = lines(a)
  const second = lines(b)
  return [
    ...[...first].filter((l) => !second.has(l)).map((l) => `- ${l}`),
    ...[...second].filter((l) => !first.has(l)).map((l) => `+ ${l}`),
  ]
}

/** Snapshot lines of one `ls -led` listing: the owner and mode word, then each ACE. */
export function aclSnapshotLines(path: string, listing: string): string[] {
  const out: string[] = []
  for (const line of listing.split("\n")) {
    if (/^\s*\d+:/.test(line)) out.push(`acl ${path} ${line.trim()}`)
    else if (/^[-dls]/.test(line)) {
      const [mode, , owner, group] = line.trim().split(/\s+/)
      out.push(`acl ${path} ${mode ?? ""} ${owner ?? ""} ${group ?? ""}`)
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Denied actions (Verify step 6)

export type Ran = { status: number | null; stdout: string; stderr: string }

/**
 * A denied action must exit non-zero with a permission error, and its control, the same action
 * by the user the plane allows it to, must exit 0: a refusal then cannot come from a wrong path
 * or a stopped listener.
 */
export function judgeDenied(name: string, denied: Ran, control: Ran): Check[] {
  const refused =
    denied.status !== 0 &&
    /Permission denied|Operation not permitted|EACCES|EPERM/i.test(
      denied.stderr
    )
  return [
    refused
      ? pass(name, `refused: ${denied.stderr.trim()}`)
      : fail(
          name,
          `want a permission refusal, got exit ${String(denied.status)}, stderr "${denied.stderr.trim()}"`
        ),
    control.status === 0
      ? pass(`${name}.control`, "the allowed user succeeds")
      : fail(
          `${name}.control`,
          `the allowed user failed too (exit ${String(control.status)}, "${control.stderr.trim()}")`
        ),
  ]
}

// ---------------------------------------------------------------------------------------------
// The isolation script's verdict

/**
 * The probes that attempt a Keychain write as the data user (#724, the checkpoint's isolation).
 * CI requires a PASS line for each: a runner has no login session, and an earlier run of the
 * write hung there (`security` waited on an authorization prompt nobody could answer). The script
 * now kills a hung write and reports it as a FAIL (`the probe did not run (error)`), so a hang is
 * a red job, never a skipped probe.
 */
const KEYCHAIN_WRITE_PROBES = ["keychain-add", "keychain-modify"] as const

/**
 * Reads the isolation script's PASS/FAIL lines and its exit status, and returns the checks CI
 * reports: every line as it is, plus a FAIL for each keychain write probe with no line at all. A
 * non-zero exit with no FAIL line, or no PASS line at all, fails: the script did not run.
 */
export function judgeIsolationLog(log: string, exitStatus: number): Check[] {
  const lines = log
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^(PASS|FAIL|SKIP) /.test(line))
  const named = new Set(
    lines.map((line) => line.slice(5).split(/[ :(]/)[0] ?? "")
  )
  const checks: Check[] = lines.map((line) => {
    const rest = line.slice(5)
    const name = rest.split(/[ :(]/)[0] ?? ""
    return {
      name,
      status: line.slice(0, 4) as Status,
      detail: rest.slice(name.length).replace(/^:?\s*/, ""),
    }
  })
  for (const probe of KEYCHAIN_WRITE_PROBES)
    if (!named.has(probe))
      checks.push(fail(probe, "the isolation log has no line for this probe"))
  if (lines.length === 0 || !lines.some((l) => l.startsWith("PASS ")))
    checks.push(fail("isolation", "the script printed no PASS line"))
  else if (exitStatus !== 0 && !lines.some((l) => l.startsWith("FAIL ")))
    checks.push(
      fail(
        "isolation",
        `the script exited ${String(exitStatus)} with no FAIL line`
      )
    )
  return checks
}

// ---------------------------------------------------------------------------------------------
// The egress allowlist, the parser, the lock settings, the real gate start and the removal (#811)

export type CurlResult = { code: string; status: number | null }

const isHttpStatus = (code: string): boolean => /^[1-5]\d\d$/.test(code)

export type EgressLiveFacts = {
  /** `pfctl -a com.apple/eido.egress -sr` */
  rules: string
  /** `pfctl -a com.apple/eido.egress -t eido_egress -T show` */
  table: string
  /** `launchctl print system/com.eido.plane.egress`, undefined when not loaded. */
  job: string | undefined
  /** The egress job's stderr log. */
  errLog: string
  /** The allowlisted host, as the gate user. */
  listed: CurlResult
  /** A host that is not on the list, as the gate user. */
  unlisted: CurlResult
  /** The same unlisted host as an unrestricted user: proves the network and host are up. */
  control: CurlResult
}

/** `infra/llama-server.md` "Outbound allowlist" > "Check", one line each (#471). */
export function judgeEgressLive(f: EgressLiveFacts, gateUid: number): Check[] {
  const loopback = (port: number) =>
    ruleFor(
      f.rules,
      gateUid,
      /\bpass\b/,
      /\blo0\b/,
      new RegExp(`\\b${String(port)}\\b`)
    )
  const addresses = f.table
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[0-9a-f:.]+(\/\d+)?$/i.test(l) && /[.:]/.test(l))
  const exit = f.job === undefined ? null : /last exit code = (\d+)/.exec(f.job)
  const checks: Check[] = [...judgeEgress(f.rules, gateUid)]
  for (const port of [1025, 1143])
    checks.push(
      loopback(port)
        ? pass(`egress gate may open loopback ${String(port)}`)
        : fail(`egress gate may open loopback ${String(port)}`, "no such rule")
    )
  checks.push(
    addresses.length > 0
      ? pass("egress table lists addresses")
      : fail("egress table lists addresses", "the table is empty"),
    exit?.[1] === "0"
      ? pass("egress job last exit code 0")
      : fail(
          "egress job last exit code 0",
          f.job === undefined
            ? "the job is not loaded"
            : `last exit code ${exit?.[1] ?? "not shown"}`
        ),
    /was not added/.test(f.errLog)
      ? fail(
          "egress.err.log has no 'was not added' line",
          f.errLog
            .split("\n")
            .filter((l) => /was not added/.test(l))
            .join("; ")
        )
      : pass("egress.err.log has no 'was not added' line"),
    isHttpStatus(f.listed.code)
      ? pass(
          "egress allowlisted host reachable as the gate user",
          f.listed.code
        )
      : fail(
          "egress allowlisted host reachable as the gate user",
          `HTTP ${f.listed.code}, curl exit ${String(f.listed.status)}`
        ),
    f.unlisted.code === "000" && f.unlisted.status === 7
      ? pass("egress unlisted host refused for the gate user", "curl exit 7")
      : fail(
          "egress unlisted host refused for the gate user",
          `HTTP ${f.unlisted.code}, curl exit ${String(f.unlisted.status)}; want 000 and exit 7`
        ),
    isHttpStatus(f.control.code)
      ? pass(
          "egress.control unlisted host reachable as an unrestricted user",
          f.control.code
        )
      : fail(
          "egress.control unlisted host reachable as an unrestricted user",
          `HTTP ${f.control.code}: the refusal above would prove nothing`
        )
  )
  return checks
}

export type ParserDaemonFacts = {
  /** `launchctl print system/com.eido.plane.parser`, undefined when not loaded. */
  launchd: string | undefined
  /** `ps -axww -o uid=,command=` (a user name is cut to 8 characters there, so the uid is matched). */
  processes: string
  runDirAces: readonly Ace[]
  socketAces: readonly Ace[]
}

/** The parser daemon on the plane: the right user, the sandbox and the preload on its command line. */
export function judgeParserDaemon(
  f: ParserDaemonFacts,
  parseUid: number
): Check[] {
  const checks: Check[] = []
  if (f.launchd === undefined)
    return [fail("parser launchd", "not loaded in the system domain")]
  const has = (re: RegExp) => re.test(f.launchd ?? "")
  checks.push(
    has(/^\s*state = running\s*$/m)
      ? pass("parser launchd state running")
      : fail(
          "parser launchd state running",
          `state is ${/^\s*state = (.*)$/m.exec(f.launchd)?.[1] ?? "not shown"}`
        ),
    has(/^\s*username = _eidoparse\s*$/m)
      ? pass("parser launchd runs as _eidoparse")
      : fail("parser launchd runs as _eidoparse", "no such username line"),
    has(/^\s*program = \/usr\/bin\/sandbox-exec\s*$/m) &&
      has(/^\s*\/\S.*\/parser\.sb\s*$/m)
      ? pass("parser launchd runs under sandbox-exec with parser.sb")
      : fail(
          "parser launchd runs under sandbox-exec with parser.sb",
          "program or profile argument missing"
        ),
    has(/^\s*\.\/src\/parsers\/no-network\.ts\s*$/m)
      ? pass("parser launchd preloads no-network.ts")
      : fail("parser launchd preloads no-network.ts", "no such argument")
  )
  const running = f.processes
    .split("\n")
    .some(
      (l) =>
        new RegExp(`^\\s*${String(parseUid)}\\s`).test(l) &&
        /broker-main\.ts/.test(l)
    )
  checks.push(
    running
      ? pass("parser broker process runs as _eidoparse")
      : fail(
          "parser broker process runs as _eidoparse",
          "no broker-main.ts process owned by _eidoparse"
        ),
    f.runDirAces.length === 0
      ? pass("parser-run directory has no ACL")
      : fail(
          "parser-run directory has no ACL",
          f.runDirAces.map((a) => `${a.kind}:${a.who}`).join(", ")
        ),
    f.socketAces.length === 0
      ? pass("parser.sock has no ACL")
      : fail(
          "parser.sock has no ACL",
          f.socketAces.map((a) => `${a.kind}:${a.who}`).join(", ")
        )
  )
  return checks
}

export type ParserSandboxFacts = {
  /** A second `sandbox-exec -f parser.sb` inside the first, as `_eidoparse`. */
  nested: CurlResult
  /** `dscacheutil -q host` under parser.sb, as `_eidoparse`: stdout. */
  dnsSandboxed: string
  /** The same lookup without the profile, as `_eidoparse`: stdout. */
  dnsControl: string
  /** A connect to the proxy port from a process preloading no-network.ts: output. */
  preload: { status: number | null; output: string }
  /** The same connect without the preload. */
  preloadControl: { status: number | null; output: string }
  /** `nc -z` to each plane loopback port as `_eidoparse` (pf blocks it) and `_eidodata` (pf passes it). */
  reach: { port: number; parser: number | null; data: number | null }[]
}

export function judgeParserSandbox(f: ParserSandboxFacts): Check[] {
  const resolved = (out: string) => /ip(v6)?_address:/.test(out)
  const checks: Check[] = [
    f.nested.status === 0
      ? pass("parser nested sandbox-exec runs under parser.sb")
      : fail(
          "parser nested sandbox-exec runs under parser.sb",
          `exit ${String(f.nested.status)}`
        ),
    resolved(f.dnsControl)
      ? pass("parser.dns.control name resolves without the profile")
      : fail(
          "parser.dns.control name resolves without the profile",
          "the lookup returned no address, so the probe below shows nothing"
        ),
    resolved(f.dnsSandboxed)
      ? fail("parser dns blocked under parser.sb", "the name resolved")
      : pass("parser dns blocked under parser.sb"),
    /NetworkBlockedError/.test(f.preload.output) && f.preload.status !== 0
      ? pass("parser no-network preload throws on net.connect")
      : fail(
          "parser no-network preload throws on net.connect",
          `exit ${String(f.preload.status)}: ${f.preload.output.trim().slice(0, 200)}`
        ),
    f.preloadControl.status === 0 && /connected/.test(f.preloadControl.output)
      ? pass("parser.preload.control connect works without the preload")
      : fail(
          "parser.preload.control connect works without the preload",
          `exit ${String(f.preloadControl.status)}: ${f.preloadControl.output.trim().slice(0, 200)}`
        ),
  ]
  for (const r of f.reach) {
    checks.push(
      r.data === 0
        ? pass(
            `parser.reach.control data user reaches loopback ${String(r.port)}`
          )
        : fail(
            `parser.reach.control data user reaches loopback ${String(r.port)}`,
            `nc exit ${String(r.data)}`
          ),
      r.parser !== null && r.parser !== 0
        ? pass(`parser user cannot reach loopback ${String(r.port)}`)
        : fail(
            `parser user cannot reach loopback ${String(r.port)}`,
            `nc exit ${String(r.parser)}`
          )
    )
  }
  return checks
}

/** A fresh keychain keeps macOS's default: lock after a timeout and on sleep. */
export function judgeKeychainDefault(info: string): Check[] {
  return /lock-on-sleep/.test(info) &&
    /timeout=\d+s/.test(info) &&
    !/no-timeout/.test(info)
    ? [
        pass(
          "keychain default lock settings before set-keychain-settings",
          info.trim()
        ),
      ]
    : [
        fail(
          "keychain default lock settings before set-keychain-settings",
          `want lock-on-sleep and timeout=<n>s, got: ${info.trim()}`
        ),
      ]
}

/** The gate keychain after `host keychain set`: never locks on a timer or on sleep. */
export function judgeKeychainConfigured(info: string): Check[] {
  return /no-timeout/.test(info) && !/lock-on-sleep/.test(info)
    ? [pass("gate keychain no-timeout and no lock on sleep", info.trim())]
    : [
        fail(
          "gate keychain no-timeout and no lock on sleep",
          `want no-timeout without lock-on-sleep, got: ${info.trim()}`
        ),
      ]
}

export type GateStartFacts = {
  /** The gate's own JSON-lines log. */
  log: string
  /** `launchctl print system/com.eido.plane.gate`, undefined when not loaded. */
  launchd: string | undefined
  /** `ps -axww -o uid=,command=`: launchd runs the launcher as root, which drops to the gate user. */
  processes: string
  /** Every file that could hold the passphrase, with its text. */
  scanned: readonly { name: string; text: string }[]
  /** The generated passphrase; never printed. */
  secret: string
}

function logEvents(log: string): string[] {
  const out: string[] = []
  for (const line of log.split("\n")) {
    try {
      const parsed: unknown = JSON.parse(line)
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "event" in parsed &&
        typeof parsed.event === "string"
      )
        out.push(parsed.event)
    } catch {
      // Not a JSON line.
    }
  }
  return out
}

/** The real gate, started by launchd with the passphrase from `host keychain set` (#821, #824). */
export function judgeGateStart(f: GateStartFacts, gateUid: number): Check[] {
  const events = logEvents(f.log)
  const unlock = events
    .map((e, i) => ({ e, i }))
    .filter(
      ({ e }) => e === "keychain_unlocked" || e === "keychain_unlock_failed"
    )
    .at(-1)
  const checks: Check[] = [
    unlock?.e === "keychain_unlocked"
      ? pass("gate log keychain_unlocked, the last unlock event")
      : fail(
          "gate log keychain_unlocked, the last unlock event",
          `events: ${events.join(", ") || "none"}`
        ),
    unlock !== undefined && events.slice(unlock.i).includes("started")
      ? pass("gate log started after the unlock")
      : fail(
          "gate log started after the unlock",
          `events: ${events.join(", ") || "none"}`
        ),
    // The checkpoint record lives in the gate keychain, so a gate that read and wrote it headless
    // logs no denial between the unlock and `started`.
    unlock !== undefined &&
    !events.slice(unlock.i).includes("control_checkpoint_denied")
      ? pass("gate log no control_checkpoint_denied after the unlock")
      : fail(
          "gate log no control_checkpoint_denied after the unlock",
          `events: ${events.join(", ") || "none"}`
        ),
  ]
  const has = (re: RegExp) => re.test(f.launchd ?? "")
  checks.push(
    has(/^\s*state = running\s*$/m)
      ? pass("gate launchd state running")
      : fail(
          "gate launchd state running",
          f.launchd === undefined ? "not loaded" : "not running"
        ),
    has(/^\s*domain = system\s*$/m)
      ? pass("gate launchd domain system, no login session")
      : fail("gate launchd domain system, no login session", "no domain line"),
    f.processes
      .split("\n")
      .some((line) =>
        new RegExp(`^\\s*${String(gateUid)}\\s+.*\\./src/main\\.ts`).test(line)
      )
      ? pass("gate process runs as _eidogate")
      : fail(
          "gate process runs as _eidogate",
          `no process of uid ${String(gateUid)} running ./src/main.ts`
        )
  )
  if (f.secret === "")
    checks.push(fail("passphrase leak scan", "no passphrase was given"))
  else {
    const leaked = f.scanned.filter((s) => s.text.includes(f.secret))
    checks.push(
      leaked.length === 0
        ? pass("passphrase leak scan", `${String(f.scanned.length)} files`)
        : fail("passphrase leak scan", leaked.map((s) => s.name).join(", "))
    )
  }
  return checks
}

export type RemovedFacts = {
  /** Users and groups still in the directory. */
  accounts: readonly string[]
  /** Paths the removal should delete that still exist. */
  paths: readonly string[]
  /** Rules still loaded, per anchor. */
  anchors: Readonly<Record<string, string>>
  /** Labels still loaded in the system domain. */
  loaded: readonly string[]
  /** ACEs left on the owner's stack directories. */
  aces: readonly { path: string; count: number }[]
}

/** `host plane remove` leaves nothing behind but what its note says it keeps. */
export function judgeRemoved(f: RemovedFacts): Check[] {
  const none = (name: string, left: readonly string[]): Check =>
    left.length === 0 ? pass(name) : fail(name, left.join(", "))
  return [
    none("removed users and groups", f.accounts),
    none(
      "removed policy files, app copy, run dir, parser dirs and plists",
      f.paths
    ),
    none(
      "removed pf rules",
      Object.entries(f.anchors)
        .filter(([, rules]) => rules.trim() !== "")
        .map(([anchor]) => anchor)
    ),
    none("removed launchd jobs", f.loaded),
    none(
      "removed ACL entries on the owner's stack directories",
      f.aces
        .filter((a) => a.count > 0)
        .map((a) => `${a.path} (${String(a.count)})`)
    ),
  ]
}

export function judgeSyntax(
  results: readonly { name: string; status: number | null; stderr: string }[]
): Check[] {
  return results.map((r) =>
    r.status === 0
      ? pass(`pf syntax ${r.name}`)
      : fail(
          `pf syntax ${r.name}`,
          `${r.stderr.trim()} (exit ${String(r.status)})`
        )
  )
}

// ---------------------------------------------------------------------------------------------
// The edges: processes, files, sockets

function run(cmd: string, args: readonly string[], input?: string): Ran {
  const r = spawnSync(cmd, args, { encoding: "utf8", input })
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr + (r.error === undefined ? "" : String(r.error)),
  }
}

function asUser(user: string, cmd: string, args: readonly string[]): Ran {
  return run("/usr/bin/sudo", ["-n", "-u", user, "--", cmd, ...args])
}

function statPaths(paths: readonly string[]): Map<string, StatFact> {
  return parseStat(run("/usr/bin/stat", ["-f", STAT_FORMAT, ...paths]).stdout)
}

function dscl(record: string, ...attrs: string[]): Map<string, string> {
  return parseDscl(
    run("/usr/bin/dscl", [".", "-read", record, ...attrs]).stdout
  )
}

function accountFacts(): AccountFacts {
  const attrs = ["UniqueID", "PrimaryGroupID"]
  const user: Record<string, Map<string, string>> = {}
  for (const n of ["_eidogate", "_eidodata", "_eidoparse"])
    user[n] = dscl(`/Users/${n}`, ...attrs)
  const groups: Record<string, Map<string, string>> = {}
  for (const n of ["_eidogate", "_eidodata", "_eidoparse", "_eidoipc"])
    groups[n] = dscl(`/Groups/${n}`, "PrimaryGroupID", "GroupMembership")
  const admins = (
    dscl("/Groups/admin", "GroupMembership").get("GroupMembership") ?? ""
  )
    .split(/\s+/)
    .filter((m) => m !== "")
  return { user, groups, admins }
}

function launchdFacts(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const label of LABELS) {
    const r = run("/bin/launchctl", ["print", `system/${label}`])
    out[label] = r.status === 0 ? r.stdout : undefined
  }
  return out
}

function lsAces(path: string): Ace[] {
  return parseAces(run("/bin/ls", ["-lde", path]).stdout)
}

function aclFacts(stackDir: string, withSocket: boolean): AclFacts {
  const home = stackDir.split("/Library/")[0] ?? ""
  const chain = [
    home,
    `${home}/Library`,
    `${home}/Library/Application Support`,
    stackDir,
    `${stackDir}/run`,
  ]
  const ancestors = new Map<string, Ace[]>()
  for (const p of chain) ancestors.set(p, lsAces(p))
  const supervisorDir = `${stackDir}/run/${SUPERVISOR_DIR_NAME}`
  const socket = `${supervisorDir}/${SUPERVISOR_SOCKET_NAME}`
  const inferenceDir = inferenceDirPath(stackDir)
  const inferenceSocket = inferenceSocketPath(stackDir)
  return {
    ancestors,
    supervisorDir: { path: supervisorDir, aces: lsAces(supervisorDir) },
    ...(withSocket ? { socket: { path: socket, aces: lsAces(socket) } } : {}),
    ...(existsDir(inferenceDir)
      ? {
          inference: {
            dir: { path: inferenceDir, aces: lsAces(inferenceDir) },
            ...(existsSocketAt(inferenceSocket)
              ? {
                  socket: {
                    path: inferenceSocket,
                    aces: lsAces(inferenceSocket),
                  },
                }
              : {}),
          },
        }
      : {}),
  }
}

/** The helper's inference socket directory and socket under the owner's stack run dir (#1069). */
const inferenceDirPath = (stackDir: string): string =>
  `${stackDir}/run/${INFERENCE_SOCKET_DIR_NAME}`
const inferenceSocketPath = (stackDir: string): string =>
  `${inferenceDirPath(stackDir)}/${INFERENCE_SOCKET_NAME}`

function existsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function existsSocketAt(path: string): boolean {
  try {
    return statSync(path).isSocket()
  } catch {
    return false
  }
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

/** Directories under the plane root (the app copy only to its top level), policy files, plists. */
function snapshotLines(stackDir: string): string[] {
  const dirs: string[] = []
  const walk = (dir: string, depth: number) => {
    dirs.push(dir)
    if (dir === `${ROOT}/app` && depth > 0) return
    for (const e of readdirSync(dir, { withFileTypes: true }))
      if (e.isDirectory()) walk(`${dir}/${e.name}`, depth + 1)
  }
  walk(ROOT, 0)
  for (const e of readdirSync(`${ROOT}/app`)) dirs.push(`${ROOT}/app/${e}`)
  dirs.push(
    LOGS,
    `${LOGS}/gate`,
    `${LOGS}/data`,
    `${LOGS}/pf`,
    `${LOGS}/parser`
  )
  const lines: string[] = []
  for (const fact of statPaths([...new Set(dirs)]).values())
    lines.push(
      `tree ${fact.path} ${fact.owner}:${fact.group} ${fact.mode} ${fact.type}`
    )
  for (const e of readdirSync(`${ROOT}/policy`))
    lines.push(`file ${ROOT}/policy/${e} ${sha256(`${ROOT}/policy/${e}`)}`)
  for (const e of readdirSync(DAEMON_DIR))
    if (e.startsWith("com.eido.plane."))
      lines.push(`file ${DAEMON_DIR}/${e} ${sha256(`${DAEMON_DIR}/${e}`)}`)
  const accounts = accountFacts()
  for (const [kind, set] of [
    ["user", accounts.user],
    ["group", accounts.groups],
  ] as const)
    for (const [name, rec] of Object.entries(set))
      lines.push(`account ${kind} ${name} ${JSON.stringify([...rec])}`)
  for (const anchor of [PF_ANCHOR, EGRESS_ANCHOR])
    for (const l of run("/sbin/pfctl", ["-a", anchor, "-sr"]).stdout.split(
      "\n"
    ))
      if (l.trim() !== "") lines.push(`pf ${anchor} ${l.trim()}`)
  const home = stackDir.split("/Library/")[0] ?? ""
  for (const p of [
    home,
    `${home}/Library`,
    `${home}/Library/Application Support`,
    stackDir,
    `${stackDir}/run`,
    `${stackDir}/run/${SUPERVISOR_DIR_NAME}`,
    inferenceDirPath(stackDir),
  ])
    lines.push(...aclSnapshotLines(p, run("/bin/ls", ["-lde", p]).stdout))
  const loaded = launchdFacts()
  for (const label of LABELS)
    lines.push(
      `launchd ${label} ${loaded[label] === undefined ? "absent" : "loaded"}`
    )
  return lines.sort()
}

// ---------------------------------------------------------------------------------------------
// Commands

const GATE_KEYCHAIN = `${ROOT}/home/gate/Library/Keychains/eido/eido.keychain-db`
const GATE_LOG = `${ROOT}/gate/gate.log`
const PARSER_SOCKET = `${ROOT}/parser-run/parser.sock`

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** The HTTP status and curl's exit status for one request; `000` when no connection was made. */
function curlResult(user: string | undefined, url: string): CurlResult {
  const args = [
    "-sS",
    "-o",
    "/dev/null",
    "-w",
    "%{http_code}",
    "--max-time",
    "10",
    url,
  ]
  const r =
    user === undefined
      ? run("/usr/bin/curl", args)
      : asUser(user, "/usr/bin/curl", args)
  return { code: r.stdout.trim(), status: r.status }
}

/** A request that may meet a slow first connection: up to three tries, the first answer wins. */
function curlRetried(user: string, url: string): CurlResult {
  let last = curlResult(user, url)
  for (let i = 1; i < 3 && !isHttpStatus(last.code); i++) {
    sleepSync(2000)
    last = curlResult(user, url)
  }
  return last
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}

function egressLive(flags: Flags, ids: PlaneIds): Check[] {
  const job = run("/bin/launchctl", ["print", "system/com.eido.plane.egress"])
  return judgeEgressLive(
    {
      rules: run("/sbin/pfctl", ["-a", EGRESS_ANCHOR, "-sr"]).stdout,
      table: run("/sbin/pfctl", [
        "-a",
        EGRESS_ANCHOR,
        "-t",
        EGRESS_TABLE,
        "-T",
        "show",
      ]).stdout,
      job: job.status === 0 ? job.stdout : undefined,
      errLog: readText(`${LOGS}/pf/egress.err.log`),
      listed: curlRetried("_eidogate", `https://${flags.publicHost}/token`),
      unlisted: curlResult("_eidogate", "https://example.com"),
      control: curlResult(undefined, "https://example.com"),
    },
    ids.gate
  )
}

function parserDaemon(ids: PlaneIds): Check[] {
  // The daemon starts at apply and binds its socket a moment later.
  for (let i = 0; i < 30; i++) {
    const printed = run("/bin/launchctl", [
      "print",
      "system/com.eido.plane.parser",
    ])
    if (
      /^\s*state = running\s*$/m.test(printed.stdout) &&
      existsSocketAt(PARSER_SOCKET)
    )
      break
    sleepSync(1000)
  }
  const printed = run("/bin/launchctl", [
    "print",
    "system/com.eido.plane.parser",
  ])
  const want = socketModes().filter((m) => m.path === PARSER_SOCKET)
  return [
    ...judgeParserDaemon(
      {
        launchd: printed.status === 0 ? printed.stdout : undefined,
        processes: run("/bin/ps", ["-axww", "-o", "uid=,command="]).stdout,
        runDirAces: lsAces(`${ROOT}/parser-run`),
        socketAces: existsSocketAt(PARSER_SOCKET) ? lsAces(PARSER_SOCKET) : [],
      },
      ids.parse
    ),
    ...judgeModes(want, statPaths(want.map((w) => w.path))),
  ]
}

function parserSandbox(flags: Flags): Check[] {
  const profile = `${ROOT}/policy/parser.sb`
  const sandboxed = (user: string, cmd: string, args: readonly string[]) =>
    asUser(user, "/usr/bin/sandbox-exec", ["-f", profile, cmd, ...args])
  const lookupArgs = ["-q", "host", "-a", "name", flags.publicHost]
  const nested = sandboxed("_eidoparse", "/usr/bin/sandbox-exec", [
    "-f",
    profile,
    "/usr/bin/true",
  ])
  const connectScript = `const s = require("node:net").connect({ host: "127.0.0.1", port: ${String(flags.egressPort)} });
    s.on("connect", () => { console.log("connected"); process.exit(0) });
    s.on("error", (e) => { console.log("error " + e.message); process.exit(3) })`
  const node = `${ROOT}/bin/node`
  const both = (r: Ran) => ({ status: r.status, output: r.stdout + r.stderr })
  return judgeParserSandbox({
    nested: { code: "", status: nested.status },
    dnsSandboxed: sandboxed("_eidoparse", "/usr/bin/dscacheutil", lookupArgs)
      .stdout,
    dnsControl: asUser("_eidoparse", "/usr/bin/dscacheutil", lookupArgs).stdout,
    preload: both(
      run(node, [
        "--import",
        `${ROOT}/app/packages/core/src/parsers/no-network.ts`,
        "-e",
        connectScript,
      ])
    ),
    preloadControl: both(run(node, ["-e", connectScript])),
    reach: [flags.egressPort, flags.llamaPort].map((port) => {
      const nc = ["-z", "-w", "3", "127.0.0.1", String(port)]
      return {
        port,
        parser: asUser("_eidoparse", "/usr/bin/nc", nc).status,
        data: asUser("_eidodata", "/usr/bin/nc", nc).status,
      }
    }),
  })
}

function gateSecurity(args: readonly string[]): Ran {
  return run("/usr/bin/sudo", [
    "-n",
    "-u",
    "_eidogate",
    "-H",
    "env",
    `HOME=${ROOT}/home/gate`,
    "/usr/bin/security",
    ...args,
  ])
}

/** What `security create-keychain` leaves, which `host keychain set` then changes (throwaway keychain). */
function gateKeychainDefault(): Check[] {
  const path = `${ROOT}/home/gate/Library/Keychains/eido/default-probe.keychain-db`
  const created = gateSecurity(["create-keychain", "-p", "throwaway", path])
  if (created.status !== 0)
    return [
      fail(
        "keychain default create",
        `${created.stderr.trim()} (exit ${String(created.status)})`
      ),
    ]
  const info = gateSecurity(["show-keychain-info", path])
  gateSecurity(["delete-keychain", path])
  return judgeKeychainDefault(info.stdout + info.stderr)
}

/** Files that could hold the passphrase if the unlock path leaked it. */
function leakSurface(): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = []
  const walk = (dir: string, pick: (name: string) => boolean) => {
    let names: string[] = []
    try {
      names = readdirSync(dir, { recursive: true, encoding: "utf8" })
    } catch {
      return
    }
    for (const name of names) {
      const path = `${dir}/${name}`
      try {
        if (statSync(path).isFile() && pick(name))
          out.push({ name: path, text: readText(path) })
      } catch {
        // Gone while walking.
      }
    }
  }
  walk(LOGS, () => true)
  walk(`${ROOT}/policy`, () => true)
  walk(DAEMON_DIR, (n) => n.startsWith("com.eido.plane."))
  out.push({ name: GATE_LOG, text: readText(GATE_LOG) })
  out.push({
    name: "ps -axww",
    text: run("/bin/ps", ["-axww", "-o", "command="]).stdout,
  })
  for (const label of LABELS)
    out.push({
      name: `launchctl print ${label}`,
      text: run("/bin/launchctl", ["print", `system/${label}`]).stdout,
    })
  return out
}

function gateStart(secret: string, ids: PlaneIds): Check[] {
  const printed = run("/bin/launchctl", ["print", "system/com.eido.plane.gate"])
  const info = gateSecurity(["show-keychain-info", GATE_KEYCHAIN])
  return [
    ...judgeGateStart(
      {
        log: readText(GATE_LOG),
        launchd: printed.status === 0 ? printed.stdout : undefined,
        processes: run("/bin/ps", ["-axww", "-o", "uid=,command="]).stdout,
        scanned: leakSurface(),
        secret,
      },
      ids.gate
    ),
    ...judgeKeychainConfigured(info.stdout + info.stderr),
  ]
}

function planeSyntax(): Check[] {
  return judgeSyntax(
    [
      ["eido-plane.pf", PF_ANCHOR],
      ["eido-egress.pf", EGRESS_ANCHOR],
    ].map(([file, anchor]) => {
      const r = run("/sbin/pfctl", [
        "-a",
        anchor ?? "",
        "-nf",
        `${ROOT}/policy/${file ?? ""}`,
      ])
      return { name: file ?? "", status: r.status, stderr: r.stderr }
    })
  )
}

function removed(flags: Flags): Check[] {
  const exists = (kind: "Users" | "Groups", name: string) =>
    run("/usr/bin/dscl", [".", "-read", `/${kind}/${name}`]).status === 0
  const accounts = [
    ...["_eidogate", "_eidodata", "_eidoparse"]
      .filter((n) => exists("Users", n))
      .map((n) => `user ${n}`),
    ...["_eidogate", "_eidodata", "_eidoparse", "_eidoipc"]
      .filter((n) => exists("Groups", n))
      .map((n) => `group ${n}`),
  ]
  const gone = [
    `${ROOT}/policy`,
    `${ROOT}/app`,
    `${ROOT}/run`,
    `${ROOT}/parser-run`,
    `${ROOT}/parser`,
    `${ROOT}/home/parser`,
    `${LOGS}/parser`,
    ...LABELS.map((l) => `${DAEMON_DIR}/${l}.plist`),
  ]
  const owned = [
    `${flags.stackDir}/run`,
    `${flags.stackDir}/run/${SUPERVISOR_DIR_NAME}`,
    inferenceDirPath(flags.stackDir),
    inferenceSocketPath(flags.stackDir),
    `${flags.stackDir}/run/${SUPERVISOR_DIR_NAME}/${SUPERVISOR_SOCKET_NAME}`,
  ]
  return judgeRemoved({
    accounts,
    paths: gone.filter((p) => statPaths([p]).has(p)),
    anchors: {
      [PF_ANCHOR]: run("/sbin/pfctl", ["-a", PF_ANCHOR, "-sr"]).stdout,
      [EGRESS_ANCHOR]: run("/sbin/pfctl", ["-a", EGRESS_ANCHOR, "-sr"]).stdout,
    },
    loaded: LABELS.filter(
      (l) => run("/bin/launchctl", ["print", `system/${l}`]).status === 0
    ),
    aces: owned
      .filter((p) => statPaths([p]).has(p))
      .map((path) => ({ path, count: lsAces(path).length })),
  })
}

type Flags = {
  firstId: number
  stackDir: string
  egressPort: number
  llamaPort: number
  publicHost: string
}

function report(part: string, checks: Check[]): number {
  const lines = [...checks.map(formatCheck), resultLine(part, checks)]
  const text = `${lines.join("\n")}\n`
  process.stdout.write(text)
  return checks.some((c) => c.status === "FAIL") ? 1 : 0
}

async function networkGuard(host: string): Promise<Check[]> {
  const checks: Check[] = []
  try {
    const { address } = await lookup(host, { family: 4 })
    checks.push(pass("network-guard dns", `${host} -> ${address}`))
    await new Promise<void>((resolve, reject) => {
      const s = connect({ host: address, port: 443, timeout: 8000 }, () => {
        s.destroy()
        resolve()
      })
      s.on("timeout", () => {
        s.destroy()
        reject(new Error("connect timed out"))
      })
      s.on("error", reject)
    })
    checks.push(pass("network-guard tcp", `${address}:443 connects`))
  } catch (error) {
    checks.push(
      fail(
        "network-guard",
        error instanceof Error ? error.message : String(error)
      )
    )
  }
  return checks
}

function verifyPart(part: string, flags: Flags, secret: string): Check[] {
  const ids = planeIds(flags.firstId)
  switch (part) {
    case "users":
      return judgeUsers(accountFacts(), ids)
    case "modes": {
      const want = layoutModes()
      return judgeModes(want, statPaths(want.map((w) => w.path)))
    }
    case "sockets": {
      const run = statPaths([`${flags.stackDir}/run`]).get(
        `${flags.stackDir}/run`
      )
      const want = [
        ...socketModes(),
        ...(run === undefined || !existsDir(inferenceDirPath(flags.stackDir))
          ? []
          : inferenceModes(
              flags.stackDir,
              run.owner,
              run.group,
              existsSocketAt(inferenceSocketPath(flags.stackDir))
            )),
      ]
      return judgeModes(want, statPaths(want.map((w) => w.path)))
    }
    case "acl":
      return judgeAcl(aclFacts(flags.stackDir, existsSocket(flags.stackDir)))
    case "pf":
      return [
        ...judgePf(run("/sbin/pfctl", ["-a", PF_ANCHOR, "-sr"]).stdout, ids, {
          egress: flags.egressPort,
          llama: flags.llamaPort,
        }),
        ...judgeEgress(
          run("/sbin/pfctl", ["-a", EGRESS_ANCHOR, "-sr"]).stdout,
          ids.gate
        ),
      ]
    case "launchd":
      return judgeLaunchd(launchdFacts())
    case "syntax":
      return planeSyntax()
    case "egress-live":
      return egressLive(flags, ids)
    case "parser":
      return parserDaemon(ids)
    case "parser-sandbox":
      return parserSandbox(flags)
    case "keychain-default":
      return gateKeychainDefault()
    case "gate-start":
      return gateStart(secret, ids)
    case "removed":
      return removed(flags)
    default:
      throw new Error(`unknown part ${part}`)
  }
}

function existsSocket(stackDir: string): boolean {
  return existsSocketAt(
    `${stackDir}/run/${SUPERVISOR_DIR_NAME}/${SUPERVISOR_SOCKET_NAME}`
  )
}

/**
 * Connects to a Unix socket as the calling user and reports the error code; `nc -U` prints
 * nothing on a refusal, so the plane's own node does the connect (`e.message` names EACCES).
 */
const CONNECT_SCRIPT =
  "const s=require('node:net').connect(process.argv[1]);" +
  "s.on('connect',()=>{s.destroy();process.exit(0)});" +
  "s.on('error',(e)=>{console.error(e.message);process.exit(1)})"

/** Verify step 6 of `infra/plane-split.md`: eight denied actions, each with its control. */
function deniedChecks(stackDir: string): Check[] {
  const nc = (user: string, path: string) =>
    asUser(user, `${ROOT}/bin/node`, ["-e", CONNECT_SCRIPT, path])
  const cat = (user: string, path: string) => asUser(user, "/bin/cat", [path])
  const touch = (user: string, path: string) =>
    asUser(user, "/usr/bin/touch", [path])
  const controlDb = `${ROOT}/gate/eido-control.db`
  const dataDb = `${ROOT}/data/eido-data.db`
  const rows: [string, Ran, Ran][] = [
    [
      "data user cannot read the gate database",
      cat("_eidodata", controlDb),
      cat("_eidogate", controlDb),
    ],
    [
      "data user cannot connect to the gate control socket",
      nc("_eidodata", `${ROOT}/run/gate-control.sock`),
      nc("_eidogate", `${ROOT}/run/gate-control.sock`),
    ],
    [
      "data user cannot write in the gate directory",
      touch("_eidodata", `${ROOT}/gate/x`),
      touch("_eidogate", `${ROOT}/gate/x`),
    ],
    [
      "gate user cannot write in the data directory",
      touch("_eidogate", `${ROOT}/data/x`),
      touch("_eidodata", `${ROOT}/data/x`),
    ],
    [
      "gate user cannot connect to the parser socket",
      nc("_eidogate", `${ROOT}/parser-run/parser.sock`),
      nc("_eidodata", `${ROOT}/parser-run/parser.sock`),
    ],
    [
      "parser cannot connect to the gate data-plane socket",
      nc("_eidoparse", `${ROOT}/run/gate-data-plane.sock`),
      nc("_eidodata", `${ROOT}/run/gate-data-plane.sock`),
    ],
    [
      "parser cannot read the data database",
      cat("_eidoparse", dataDb),
      cat("_eidodata", dataDb),
    ],
    // The helper's inference socket (#1069): the data user's control passes only when the
    // directory's inherited ACE reached the socket, so a wrong ACL fails this row.
    [
      "gate user cannot connect to the inference socket",
      nc("_eidogate", inferenceSocketPath(stackDir)),
      nc("_eidodata", inferenceSocketPath(stackDir)),
    ],
  ]
  for (const user of ["_eidogate", "_eidodata"])
    for (const dir of ["gate", "data"])
      run("/usr/bin/sudo", [
        "-n",
        "-u",
        user,
        "--",
        "/bin/rm",
        "-f",
        `${ROOT}/${dir}/x`,
      ])
  return rows.flatMap(([name, denied, control]) =>
    judgeDenied(name, denied, control)
  )
}

const AUDIT_TABLE =
  "CREATE TABLE audit_log (seq INTEGER PRIMARY KEY, ts TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, detail_hash TEXT NOT NULL, prev_hash TEXT NOT NULL)"
const CHAIN: readonly (readonly (string | number)[])[] = [
  [
    1,
    "2026-01-01T00:00:00.000Z",
    "gate",
    "intent.approve",
    "intent-1",
    "a".repeat(64),
    "0".repeat(64),
  ],
  [
    2,
    "2026-01-01T00:00:01.000Z",
    "gate",
    "intent.execute",
    "intent-1",
    "b".repeat(64),
    "050f3db3b4c6a448d44237b28091446f0141aa8c0999397660ea923eb52a1464",
  ],
]
/** The blob's bytes; its name is their SHA-256 (FIPS 180 test vector for "abc"). */
export const BLOB_BYTES = "abc"
export const BLOB_HASH =
  "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"

function seed(ids: PlaneIds): Check[] {
  const control = `${ROOT}/gate/eido-control.db`
  const data = `${ROOT}/data/eido-data.db`
  const cdb = new DatabaseSync(control)
  cdb.exec(AUDIT_TABLE)
  for (const row of CHAIN)
    cdb
      .prepare(
        "INSERT INTO audit_log (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(...row)
  cdb.close()
  const ddb = new DatabaseSync(data)
  ddb.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)")
  ddb.prepare("INSERT INTO notes (id, body) VALUES (?, ?)").run(1, "synthetic")
  ddb.close()
  const bucket = `${ROOT}/data/blobs/${BLOB_HASH.slice(0, 2)}`
  mkdirSync(bucket, { recursive: true })
  const blob = `${bucket}/${BLOB_HASH}`
  writeFileSync(blob, BLOB_BYTES)
  chownSync(control, ids.gate, ids.gate)
  chmodSync(control, 0o600)
  for (const p of [data, blob]) {
    chownSync(p, ids.data, ids.data)
    chmodSync(p, 0o600)
  }
  for (const p of [`${ROOT}/data/blobs`, bucket]) {
    chownSync(p, ids.data, ids.data)
    chmodSync(p, 0o700)
  }
  return [pass("seed", "control db, data db and one blob written")]
}

function keychain(): Check[] {
  const dir = `${ROOT}/home/gate/Library/Keychains/eido`
  const path = `${dir}/eido.keychain-db`
  const password = createHash("sha256")
    .update(String(process.pid) + String(Date.now()))
    .digest("hex")
  const env = { ...process.env, HOME: `${ROOT}/home/gate` }
  const as = (args: string[]) =>
    spawnSync(
      "/usr/bin/sudo",
      ["-n", "-u", "_eidogate", "-H", "--", "/usr/bin/security", ...args],
      {
        encoding: "utf8",
        env,
      }
    )
  const steps: [string, string[]][] = [
    ["create-keychain", ["create-keychain", "-p", password, path]],
    ["set-keychain-settings", ["set-keychain-settings", path]],
    ["unlock-keychain", ["unlock-keychain", "-p", password, path]],
  ]
  for (const [name, args] of steps) {
    const r = as(args)
    if (r.status !== 0)
      return [
        fail(
          `keychain ${name}`,
          `${r.stderr.trim()} (exit ${String(r.status)})`
        ),
      ]
  }
  return [pass("keychain", `created and unlocked at ${path}`)]
}

function standIns(flags: Flags, ids: PlaneIds, pidFile: string): void {
  const own = (path: string, uid: number, gid: number, mode: number) => {
    chownSync(path, uid, gid)
    chmodSync(path, mode)
  }
  const sockets: [string, number, number, number][] = [
    [`${ROOT}/run/gate-data-plane.sock`, ids.gate, ids.ipcGid, 0o660],
    [`${ROOT}/run/gate-control.sock`, ids.gate, ids.ipcGid, 0o600],
    [`${ROOT}/parser-run/parser.sock`, ids.parse, ids.data, 0o660],
  ]
  const supervisorDir = `${flags.stackDir}/run/${SUPERVISOR_DIR_NAME}`
  const supervisor = statSync(supervisorDir)
  sockets.push([
    `${supervisorDir}/${SUPERVISOR_SOCKET_NAME}`,
    supervisor.uid,
    supervisor.gid,
    0o600,
  ])
  // The helper's inference socket: a fresh 0600 socket made by the owner's helper in the
  // directory whose inherited ACE admits the data user (#1069). It is created here as root and
  // handed to the owner, so the ACE it carries is the one the directory handed down.
  const inferenceDir = statSync(inferenceDirPath(flags.stackDir))
  sockets.push([
    inferenceSocketPath(flags.stackDir),
    inferenceDir.uid,
    inferenceDir.gid,
    0o600,
  ])
  const servers: { s: Server; path: string }[] = []
  for (const [path, uid, gid, mode] of sockets) {
    try {
      unlinkSync(path)
    } catch {
      // No stale socket.
    }
    const s = createServer((c) => c.end())
    s.listen(path, () => own(path, uid, gid, mode))
    servers.push({ s, path })
  }
  for (const port of [flags.egressPort, flags.llamaPort]) {
    const s = createServer((c) => c.end())
    s.listen(port, "127.0.0.1")
    servers.push({ s, path: "" })
  }
  writeFileSync(pidFile, String(process.pid))
  const stop = () => {
    for (const { s, path } of servers) {
      s.close()
      if (path !== "")
        try {
          unlinkSync(path)
        } catch {
          // Already gone.
        }
    }
    process.exit(0)
  }
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
  setTimeout(() => {
    process.stdout.write("stand-ins ready\n")
  }, 500)
}

function backupOwners(restoreDir: string): Check[] {
  const want = restoredModes(restoreDir, BLOB_HASH)
  return judgeModes(want, statPaths(want.map((w) => w.path)))
}

export async function main(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      "first-id": { type: "string", default: "451" },
      "stack-dir": { type: "string", default: "" },
      "egress-port": { type: "string", default: "18080" },
      "llama-port": { type: "string", default: "18081" },
      "public-host": { type: "string", default: "oauth2.googleapis.com" },
      "pid-file": { type: "string", default: "/var/run/eido-ci-stand-ins.pid" },
      "passphrase-stdin": { type: "boolean", default: false },
    },
  })
  const flags: Flags = {
    firstId: Number(values["first-id"]),
    stackDir: values["stack-dir"] ?? "",
    egressPort: Number(values["egress-port"]),
    llamaPort: Number(values["llama-port"]),
    publicHost: values["public-host"] ?? "",
  }
  const [command, arg] = positionals
  const ids = planeIds(flags.firstId)
  switch (command) {
    case "guard":
      return report("network-guard", await networkGuard(flags.publicHost))
    case "snapshot":
      process.stdout.write(`${snapshotLines(flags.stackDir).join("\n")}\n`)
      return 0
    case "diff": {
      const second = positionals[2]
      if (arg === undefined || second === undefined)
        throw new Error("diff needs two snapshot files")
      const delta = diffSnapshots(
        readFileSync(arg, "utf8"),
        readFileSync(second, "utf8")
      )
      const checks =
        delta.length === 0
          ? [
              pass(
                "idempotency",
                "a second apply changed nothing the snapshot sees"
              ),
            ]
          : [fail("idempotency", `\n${delta.join("\n")}`)]
      return report("idempotency", checks)
    }
    case "verify":
      return report(
        `verify ${arg ?? ""}`,
        verifyPart(
          arg ?? "",
          flags,
          // The generated passphrase, piped in so it is in no argument and no environment.
          values["passphrase-stdin"] ? readFileSync(0, "utf8").trim() : ""
        )
      )
    case "seed":
      return report("seed", seed(ids))
    case "keychain":
      return report("keychain", keychain())
    case "stand-ins":
      standIns(flags, ids, values["pid-file"] ?? "")
      return await new Promise<number>(() => undefined)
    case "denied":
      if (flags.stackDir === "") throw new Error("denied needs --stack-dir")
      return report("denied-actions", deniedChecks(flags.stackDir))
    case "backup-owners":
      if (arg === undefined)
        throw new Error("backup-owners needs the restore directory")
      return report("backup-restore-owners", backupOwners(arg))
    case "isolation-verdict": {
      const status = positionals[2]
      if (arg === undefined || status === undefined)
        throw new Error(
          "isolation-verdict needs the log file and the exit status"
        )
      return report(
        "isolation",
        judgeIsolationLog(readFileSync(arg, "utf8"), Number(status))
      )
    }
    case "resolve": {
      const { address } = await lookup(arg ?? flags.publicHost, { family: 4 })
      process.stdout.write(`${address}\n`)
      return 0
    }
    default:
      throw new Error(`unknown command ${command ?? "(none)"}`)
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`
      )
      process.exitCode = 1
    }
  )
}
