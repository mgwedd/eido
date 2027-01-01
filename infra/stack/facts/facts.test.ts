import { describe, expect, it } from "vitest"

import {
  CHECK_SOURCE,
  FEATURES,
  featureViews,
  forYou,
  newlyProved,
  problems,
  type StackUpdate,
} from "@eido/schemas"

import { SettingsError } from "../settings.ts"
import {
  AGENTS,
  BRIDGE,
  crash,
  DAY,
  FILE_HELPER,
  fresh,
  halfDone,
  HELPER,
  HOME,
  infoLine,
  installed,
  KEYCHAIN,
  LLAMA,
  look,
  MODEL,
  NOW,
  ok,
  READER,
  reply,
  RESTIC,
  RUN,
  shortAddress,
  STACK,
  STAMP,
  stop,
  storedLine,
  tailscale,
  type FakeMac,
} from "./test-support.ts"

const DARWIN = { platform: "darwin", plane: "single" } as const

describe("three whole installs", () => {
  it("a fresh Mac: the parts first, then the keychain, Tailscale and the model", async () => {
    const { codes, says, unchecked } = await look(fresh())
    expect(unchecked).toEqual([])
    expect(codes.slice(0, 4)).toEqual([
      "mac.parts missing",
      "vault.keychain missing",
      "phone-access.tailscale missing",
      "mac.login-agent off",
    ])
    expect(says[0]).toBe("Some of eido's own parts are not installed.")
    // Nothing that was never asked for is a problem: no Bridge, no relay, no helper.
    expect(codes.join()).not.toMatch(/proton|claude|apple|files|messages/)
  })

  it("an older install without records: nothing to fix, and its steps are written down as done", async () => {
    const { codes, facts, unchecked } = await look(installed())
    expect(unchecked).toEqual([])
    expect(codes).toEqual([])
    const steps = newlyProved(
      FEATURES,
      facts,
      [],
      DARWIN,
      "2026-01-15T12:00:00Z"
    )
    expect(steps.map(({ step }) => step)).toEqual(
      expect.arrayContaining([
        "mac/file-vault",
        "mac/start-at-login",
        "vault/create",
        "vault/keep-open",
        "phone-access/tailscale",
        "phone-access/address",
        "model/download",
        "apple/helper",
        "messages/reader",
        "files/helper",
        "claude/relay",
        "messages/access",
        "proton-mail/trust",
        "backup/nightly",
        "shortcut/address",
        "updates/look-daily",
      ])
    )
  })

  it("a setup that stopped half way: only what comes next", async () => {
    const { codes, says } = await look(halfDone())
    expect(codes.slice(0, 2)).toEqual([
      "mac.processes stopped",
      "mac.login-agent off",
    ])
    expect(says[0]).toBe("eido is stopped.")
    // Before the first start no address is expected to lead anywhere.
    expect(codes.join()).not.toContain("phone-access.address")
  })

  it("answers for every check that is the Mac's, and for no other", async () => {
    const { facts } = await look(installed())
    const mine = Object.entries(CHECK_SOURCE).flatMap(([check, source]) =>
      source === "mac" ? [check] : []
    )
    expect([...new Set(facts.map(({ check }) => check))].sort()).toEqual(
      mine.sort()
    )
  })
})

type Row = [
  state: string,
  change: (mac: FakeMac) => unknown,
  /** Everything the doctor then shows, first problem first. */
  expected: string[],
  /** What --details adds to the first of them. */
  technical?: RegExp,
]
const env = (mac: FakeMac, change: Record<string, string>) =>
  (mac.probe.env = { ...mac.probe.env, ...change })
const E4B = `${STACK}/models/gemma-4-E4B_q4_0-it.gguf`
const SMALL_HEALTH = "http://127.0.0.1:8082/health"
/** The smaller model's file, whole. */
const haveE4b = (mac: FakeMac) => {
  mac.stats.set(E4B, { isFile: true, mode: 0o100644, size: 5154941280 })
  mac.hashes.set(
    E4B,
    "676c35070db6dbe52f93e9c864ee0fba4eddea94b9c875d9cb10daff453fbaee"
  )
}
/** The smaller model runs beside the main one. */
const withSmall = (mac: FakeMac) => {
  haveE4b(mac)
  env(mac, { EIDO_LLAMA_SMALL_MODEL: "gemma-4-e4b" })
  mac.files.set(`${AGENTS}/com.eido.llama-server-small.plist`, "")
  mac.web.set(SMALL_HEALTH, 200)
}
const without = (mac: FakeMac, ...keys: string[]) =>
  (mac.probe.env = Object.fromEntries(
    Object.entries(mac.probe.env).filter(([key]) => !keys.includes(key))
  ))
const serve = (mac: FakeMac, config: unknown) =>
  mac.runs.set("tailscale serve status --json", ok(JSON.stringify(config)))
const ROUTES = {
  "/": { Proxy: "http://127.0.0.1:3000" },
  "/api/core": { Proxy: "http://127.0.0.1:8789" },
  "/api/gate": { Proxy: "http://127.0.0.1:8791" },
}
const routes = (handlers: object, more: object = {}) => ({
  TCP: { "8443": { HTTPS: true } },
  Web: { "node.example.ts.net:8443": { Handlers: handlers } },
  ...more,
})
const failed = (stderr: string, code = 1) => ({ code, stdout: "", stderr })
const update = (mac: FakeMac, change: Partial<StackUpdate>) =>
  (mac.update = { ...mac.update, ...change })
const seen = (last: object): Partial<StackUpdate> => ({
  last: {
    commit: "b".repeat(40),
    at: "2026-01-14T12:00:00Z",
    seen: false,
    ...last,
  } as NonNullable<StackUpdate["last"]>,
})

const BROKEN: Row[] = [
  // Tailscale and eido's address
  [
    "Tailscale is stopped",
    (mac) =>
      mac.runs.set(
        "tailscale status --json",
        ok(JSON.stringify({ BackendState: "Stopped" }))
      ),
    ["phone-access.tailscale stopped"],
    /not connected \(Stopped\)/,
  ],
  [
    "Tailscale's program does not answer",
    (mac) =>
      mac.runs.set(
        "tailscale status --json",
        failed("failed to connect to local tailscaled")
      ),
    ["phone-access.tailscale stopped"],
    /failed to connect/,
  ],
  [
    "Tailscale is signed out",
    (mac) =>
      mac.runs.set("tailscale status --json", {
        ...failed(""),
        stdout: JSON.stringify({ BackendState: "NeedsLogin" }),
      }),
    ["phone-access.tailscale signed-out"],
  ],
  [
    "Tailscale was removed",
    (mac) => mac.runs.delete("tailscale status --json"),
    ["phone-access.tailscale missing"],
  ],
  [
    "this Mac has no name in Tailscale",
    (mac) =>
      mac.runs.set("tailscale status --json", tailscale({}, { DNSName: "" })),
    ["phone-access.tailscale no-name"],
  ],
  [
    "MagicDNS is off",
    (mac) =>
      mac.runs.set(
        "tailscale status --json",
        tailscale({ CurrentTailnet: { MagicDNSEnabled: false } })
      ),
    ["phone-access.tailscale no-name"],
    /MagicDNS is off/,
  ],
  [
    "HTTPS is off for the tailnet",
    (mac) =>
      mac.runs.set("tailscale status --json", tailscale({ CertDomains: null })),
    ["phone-access.tailscale no-https"],
    /HTTPS certificates are off/,
  ],
  [
    "this Mac's key ends in 14 days",
    (mac) =>
      mac.runs.set(
        "tailscale status --json",
        tailscale({}, { KeyExpiry: new Date(NOW + 14 * DAY).toISOString() })
      ),
    ["phone-access.tailscale key-expiring"],
  ],
  [
    "eido's routes are gone",
    (mac) => serve(mac, {}),
    ["phone-access.address missing"],
    /nothing is served on port 8443/,
  ],
  [
    "one route leads somewhere else",
    (mac) =>
      serve(mac, routes({ ...ROUTES, "/": { Proxy: "http://127.0.0.1:9" } })),
    ["phone-access.address missing"],
  ],
  [
    "another program added a route at eido's port",
    (mac) =>
      serve(mac, routes({ ...ROUTES, "/x": { Proxy: "http://127.0.0.1:9" } })),
    ["phone-access.address taken"],
    /unexpected route \/x/,
  ],
  [
    "Funnel is on for eido's port",
    (mac) =>
      serve(
        mac,
        routes(ROUTES, { AllowFunnel: { "node.example.ts.net:8443": true } })
      ),
    ["phone-access.address public"],
    /funnel is on for port 8443/,
  ],
  [
    "Tailscale does not say where the routes lead",
    (mac) => mac.runs.set("tailscale serve status --json", failed("busy")),
    ["phone-access.address not-checked"],
    /busy/,
  ],
  // The keychain
  [
    "the keychain is gone",
    (mac) => mac.stats.delete(KEYCHAIN),
    ["vault.keychain missing"],
  ],
  [
    "the keychain is there and no longer named",
    (mac) => without(mac, "EIDO_GATE_KEYCHAIN_PATH"),
    ["vault.keychain not-named"],
    /EIDO_GATE_KEYCHAIN_PATH is not set/,
  ],
  [
    "the line that names the keychain was cut short",
    (mac) => {
      mac.probe.env = {
        ...mac.probe.env,
        EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN.slice(0, 20),
      }
    },
    ["vault.keychain not-named"],
  ],
  [
    "the keychain's path is a folder",
    (mac) => mac.stats.set(KEYCHAIN, { isFile: false, mode: 0o40700, size: 1 }),
    ["vault.keychain not-a-file"],
  ],
  [
    "others can open the keychain's file",
    (mac) => mac.stats.set(KEYCHAIN, { isFile: true, mode: 0o100644, size: 1 }),
    ["vault.keychain wrong-mode"],
    /mode 0644/,
  ],
  [
    "the keychain is locked while eido runs",
    (mac) => mac.runs.set(infoLine, failed("User interaction is not allowed.")),
    ["vault.keychain locked"],
  ],
  [
    "the keychain locks by itself",
    (mac) =>
      mac.runs.set(infoLine, ok("", `Keychain "${KEYCHAIN}" timeout=300s\n`)),
    ["vault.keychain can-lock"],
  ],
  [
    "no passphrase is stored",
    (mac) => mac.runs.delete(storedLine),
    ["vault.keychain no-passphrase"],
  ],
  // What runs
  [
    "eido was stopped",
    (mac) => stop(mac, "gate", "core", "web"),
    ["mac.processes stopped"],
  ],
  [
    "core was stopped from the app",
    (mac) => stop(mac, "core"),
    ["mac.processes core-stopped"],
  ],
  [
    "a part crashed a moment ago",
    (mac) => crash(mac, "gate"),
    ["mac.processes restarting"],
    /gate stopped unexpectedly; see .*gate\.log/,
  ],
  [
    "a part keeps crashing",
    (mac) => {
      crash(mac, "web")
      mac.files.set(
        `${RUN}/heal.json`,
        JSON.stringify({ attempts: 3, at: NOW, pending: true })
      )
    },
    ["mac.processes crashed"],
    /tried again 3 times/,
  ],
  [
    "a part crashed and nothing watches",
    (mac) => {
      crash(mac, "gate", "web")
      mac.jobs.delete("com.eido.stack")
    },
    ["mac.processes crashed", "mac.login-agent not-loaded"],
  ],
  [
    "core alone crashed and nothing watches",
    (mac) => {
      crash(mac, "core")
      mac.files.delete(`${AGENTS}/com.eido.stack.plist`)
    },
    ["mac.processes core-stopped", "mac.login-agent off"],
  ],
  [
    "the last start failed",
    (mac) => {
      stop(mac, "gate", "core", "web")
      mac.files.set(`${RUN}/start-failed`, "web exited with code 1\n")
    },
    ["mac.processes did-not-start"],
    /web exited with code 1/,
  ],
  [
    "the pid now belongs to another program",
    (mac) => {
      mac.processes.set(103, "/usr/bin/other")
      mac.listeners.delete(3000)
    },
    ["mac.processes restarting"],
  ],
  [
    "the login agent runs from a place that is gone",
    (mac) => mac.files.delete("/repo/infra/stack/supervisor-main.ts"),
    ["mac.login-agent old-place"],
    /supervisor-main\.ts, which does not exist/,
  ],
  [
    "another program holds eido's port",
    (mac) => {
      stop(mac, "web")
      mac.listeners.set(3000, "p9\ncnode\nn*:3000\n")
      mac.processes.set(9, "other")
    },
    ["mac.ports taken"],
    /3000 \(web\) is in use by pid 9 \(node\)/,
  ],
  [
    "a part answers beyond this Mac",
    (mac) => mac.listeners.set(3000, "p103\ncnode\nn*:3000\n"),
    ["mac.ports exposed"],
    /reachable beyond loopback/,
  ],
  // The Mac
  [
    "Node is too old",
    (mac) => (mac.probe.nodeVersion = "v22.1.0"),
    ["mac.node old"],
    /v22\.1\.0/,
  ],
  [
    "no version of Node is asked for",
    (mac) => mac.files.set("/repo/package.json", "{}"),
    ["mac.node unknown"],
  ],
  [
    "the installed parts are of another version",
    (mac) => mac.files.set("/repo/node_modules/.pnpm/lock.yaml", "lock 1"),
    ["mac.parts out-of-date"],
  ],
  [
    "the disk is nearly full",
    (mac) => (mac.free = 2 * 1024 ** 3),
    ["mac.disk low"],
    /2\.0 GB free/,
  ],
  [
    "the disk does not say how much is free",
    (mac) => (mac.free = undefined),
    ["mac.disk unknown"],
  ],
  [
    "FileVault is off",
    (mac) => mac.runs.set("fdesetup status", ok("FileVault is Off.\n")),
    ["mac.filevault off"],
  ],
  [
    "FileVault is at work",
    (mac) =>
      mac.runs.set(
        "fdesetup status",
        ok("FileVault is On.\nEncryption in progress: Percent completed = 5\n")
      ),
    ["mac.filevault turning-on"],
  ],
  [
    "macOS does not say whether FileVault is on",
    (mac) => mac.runs.delete("fdesetup status"),
    ["mac.filevault unknown"],
  ],
  [
    "a setting has a value eido cannot use",
    (mac) => env(mac, { EIDO_WEB_PORT: "x" }),
    ["mac.settings invalid"],
    /EIDO_WEB_PORT/,
  ],
  [
    "the last setting did not work and was put back",
    (mac) => {
      mac.files.set(`${RUN}/setting-put-back`, "gate exited with code 1\n")
      mac.modified.set(`${RUN}/setting-put-back`, NOW - 60_000)
    },
    ["mac.settings put-back"],
    /gate exited/,
  ],
  // The helpers
  [
    "the calendar helper is gone",
    (mac) => mac.files.delete(HELPER),
    ["apple.helper not-running"],
  ],
  [
    "the calendar helper does not run",
    (mac) => mac.jobs.set("com.eido.eventkit-helper", "waiting"),
    ["apple.helper not-running"],
    /is waiting/,
  ],
  [
    "the calendar helper is not the pinned one",
    (mac) => mac.hashes.set(HELPER, "2".repeat(64)),
    ["apple.helper older"],
    /stack\.env pins/,
  ],
  [
    "the calendar helper was built from older sources",
    (mac) => mac.files.set(`${HELPER}.source`, "4".repeat(64)),
    ["apple.helper older"],
    /built from older sources/,
  ],
  [
    "a helper without a record is older than its sources",
    (mac) => {
      mac.files.delete(`${FILE_HELPER}.source`)
      const line =
        "git -C /repo log -1 --format=%ct HEAD -- packages/gate/native/file-helper/Cargo.toml packages/gate/native/file-helper/Cargo.lock packages/gate/native/file-helper/rust-toolchain.toml packages/gate/native/file-helper/src"
      mac.runs.set(line, ok(`${(NOW - DAY) / 1000}\n`))
    },
    ["files.helper older"],
  ],
  [
    "the folder helper is gone",
    (mac) => mac.files.delete(FILE_HELPER),
    ["files.helper gone"],
  ],
  [
    "the folder helper is not the pinned one",
    (mac) => mac.hashes.set(FILE_HELPER, "2".repeat(64)),
    ["files.helper older"],
  ],
  [
    "eido's data is on a disk that ignores who owns a file",
    (mac) =>
      mac.runs.set(
        "mount",
        ok("/dev/disk3s5 on /System/Volumes/Data (hfs, local, noowners)\n")
      ),
    ["mac.volume unsafe"],
    /noowners/,
  ],
  [
    "nobody can say what disk eido's data is on",
    (mac) => mac.runs.delete("mount"),
    ["mac.volume unsafe"],
    /could not be checked/,
  ],
  [
    "the Messages reader has no Full Disk Access",
    (mac) => (mac.reader = reply({ ok: false, code: "no_full_disk_access" })),
    ["messages.reader no-access"],
    new RegExp(`${READER} has no Full Disk Access`),
  ],
  [
    "the Messages reader stopped",
    (mac) => (mac.reader = { kind: "absent" }),
    ["messages.reader not-running"],
  ],
  [
    "macOS keeps texts in a new way",
    (mac) => (mac.reader = reply({ ok: false, code: "schema_mismatch" })),
    ["messages.reader new-layout"],
  ],
  [
    "the Messages reader was built from older sources",
    (mac) => mac.files.set(`${READER}.source`, "4".repeat(64)),
    ["messages.reader older"],
  ],
  // Proton
  [
    "Bridge is not running",
    (mac) => mac.jobs.delete("com.eido.proton-bridge"),
    ["proton-mail.bridge stopped"],
  ],
  [
    "nobody is signed in to Bridge",
    (mac) => (mac.imap = undefined),
    ["proton-mail.bridge not-signed-in"],
    /port 1143 does not answer/,
  ],
  [
    "another program answers on Bridge's port",
    (mac) => (mac.imap = "220 smtp"),
    ["proton-mail.bridge not-signed-in"],
  ],
  [
    "two Bridges run",
    (mac) => mac.processes.set(201, BRIDGE),
    ["proton-mail.bridge two-copies"],
    /2 Bridges run/,
  ],
  [
    "Bridge also starts itself at login",
    (mac) => mac.files.set(`${AGENTS}/Proton Mail Bridge.plist`, ""),
    ["proton-mail.bridge two-copies"],
  ],
  [
    "eido was never told which mailbox to read, so it reads nothing",
    (mac) => without(mac, "EIDO_PROTON_USERNAME"),
    ["proton-mail.account not-read"],
  ],
  [
    "eido does not trust this Bridge yet",
    (mac) =>
      without(
        mac,
        "EIDO_BRIDGE_CERT_PATH",
        "EIDO_BRIDGE_CERT_SHA256",
        "EIDO_BRIDGE_HOST"
      ),
    ["proton-mail.account not-trusted"],
    /EIDO_BRIDGE_HOST is not set and Bridge's certificate is not pinned/,
  ],
  [
    "Bridge's certificate file is gone",
    (mac) => mac.files.delete(`${STACK}/bridge-cert.pem`),
    ["proton-mail.account not-trusted"],
  ],
  // The model
  [
    "there is no model",
    (mac) => mac.stats.delete(MODEL),
    ["model.file missing"],
    /gemma-4-E4B/,
  ],
  [
    "there is no model, and no room for the one eido suggests",
    (mac) => {
      mac.stats.delete(MODEL)
      mac.free = 5.5 * 1024 ** 3
    },
    ["model.file no-room"],
    /bytes free for 5154941280/,
  ],
  [
    "the model's file is cut short",
    (mac) => mac.stats.set(MODEL, { isFile: true, mode: 0o100644, size: 12 }),
    ["model.file damaged"],
  ],
  [
    "the model's file is not the pinned one",
    (mac) => mac.hashes.set(MODEL, "2".repeat(64)),
    ["model.file damaged"],
  ],
  [
    "eido was told to use a model it does not know",
    (mac) => env(mac, { EIDO_LLAMA_MODEL: "nothing" }),
    ["model.file unknown"],
  ],
  [
    "the program that runs the model is missing",
    (mac) => mac.runs.delete(`${LLAMA} --version`),
    ["model.file no-engine"],
  ],
  [
    "the model is loading",
    (mac) => mac.web.set("http://127.0.0.1:8080/health", 503),
    ["model.server loading"],
  ],
  [
    "the model's server stopped",
    (mac) => mac.web.delete("http://127.0.0.1:8080/health"),
    ["model.server stopped"],
  ],
  [
    "the model's server was never set up",
    (mac) => {
      mac.web.delete("http://127.0.0.1:8080/health")
      mac.files.delete(`${AGENTS}/com.eido.llama-server.plist`)
    },
    ["model.server not-set-up"],
  ],
  // The second, smaller model
  ["both models answer", (mac) => withSmall(mac), []],
  [
    "the smaller model is loading",
    (mac) => {
      withSmall(mac)
      mac.web.set(SMALL_HEALTH, 503)
    },
    ["model.small loading"],
  ],
  [
    "the smaller model stopped",
    (mac) => {
      withSmall(mac)
      mac.web.delete(SMALL_HEALTH)
    },
    ["model.small stopped"],
    /8082\/health does not answer/,
  ],
  [
    "the smaller model's agent is gone",
    (mac) => {
      withSmall(mac)
      mac.web.delete(SMALL_HEALTH)
      mac.files.delete(`${AGENTS}/com.eido.llama-server-small.plist`)
    },
    ["model.small not-set-up"],
  ],
  [
    "the smaller model's file is gone",
    (mac) => {
      withSmall(mac)
      mac.stats.delete(E4B)
    },
    ["model.small not-usable"],
  ],
  [
    "the smaller model's file is not the pinned one",
    (mac) => {
      withSmall(mac)
      mac.hashes.delete(E4B)
    },
    ["model.small not-usable"],
  ],
  [
    "the smaller model is one eido does not know",
    (mac) => env(mac, { EIDO_LLAMA_SMALL_MODEL: "nothing" }),
    ["model.small not-usable"],
  ],
  [
    "the two models do not fit in memory",
    (mac) => {
      withSmall(mac)
      mac.probe.totalMemory = 24 * 1024 ** 3
    },
    ["model.small no-memory"],
  ],
  [
    "both models are the same one",
    (mac) =>
      env(mac, {
        EIDO_LLAMA_MODEL: "gemma-4-26b-a4b",
        EIDO_LLAMA_SMALL_MODEL: "gemma-4-26b-a4b",
      }),
    ["model.small same"],
  ],
  // The backup
  [
    "nothing backs up eido",
    (mac) => {
      mac.files.delete(`${AGENTS}/com.eido.backup.plist`)
      mac.files.delete(RESTIC)
    },
    ["backup.setup off"],
  ],
  [
    "the backup has no password",
    (mac) =>
      mac.runs.delete(
        "security find-generic-password -s eido-backup -a restic"
      ),
    ["backup.setup no-password"],
  ],
  [
    "the backup drive has no backup",
    (mac) => mac.files.delete("/Volumes/EidoBackup/restic/config"),
    ["backup.setup no-repository"],
  ],
  [
    "the backup does not run by itself",
    (mac) => mac.files.delete(`${AGENTS}/com.eido.backup.plist`),
    ["backup.setup no-schedule"],
  ],
  [
    "the backup's job is not loaded",
    (mac) => mac.jobs.delete("com.eido.backup"),
    ["backup.setup no-schedule"],
  ],
  [
    "the backup runs from a place that is gone",
    (mac) => mac.files.delete("/repo/infra/backup/bin.ts"),
    ["backup.setup no-schedule"],
  ],
  [
    "the backup drive is away",
    (mac) => {
      mac.files.delete("/Volumes/EidoBackup")
      mac.files.delete("/Volumes/EidoBackup/restic/config")
    },
    ["backup.drive absent"],
  ],
  [
    "no backup has finished yet",
    (mac) => mac.files.delete(STAMP),
    ["backup.last never"],
  ],
  [
    "the last backup is old",
    (mac) => mac.files.set(STAMP, new Date(NOW - 9 * DAY).toISOString()),
    ["backup.last old"],
  ],
  // The relay and the short address
  [
    "the relay does not answer",
    (mac) => mac.web.delete("http://127.0.0.1:23917/agent/poll"),
    ["claude.relay not-answering"],
  ],
  [
    "another program holds the relay's port",
    (mac) => mac.web.set("http://127.0.0.1:23917/agent/poll", 200),
    ["claude.relay not-the-relay"],
    /status 200/,
  ],
  [
    "the short address does not answer",
    (mac) => shortAddress(mac, { status: failed("no socket") }),
    ["shortcut.address stopped"],
  ],
  [
    "the short address's program was removed",
    (mac) => mac.files.delete("/opt/homebrew/opt/tailscale/bin/tailscale"),
    ["shortcut.address stopped"],
  ],
  [
    "the short address leads to an old name of this Mac",
    (mac) => shortAddress(mac, { to: "https://old.example.ts.net:8443$x" }),
    ["shortcut.address wrong-address"],
    /old\.example\.ts\.net/,
  ],
  [
    "the short address's key ends soon",
    (mac) =>
      shortAddress(mac, {
        status: tailscale(
          {},
          { KeyExpiry: new Date(NOW + 3 * DAY).toISOString() }
        ),
      }),
    ["shortcut.address key-expiring"],
  ],
  // The extra web sign-in
  [
    "the extra web sign-in is on without its file",
    (mac) => env(mac, { AUTH0_DOMAIN: "tenant.example.invalid" }),
    ["phone-access.sign-in missing"],
  ],
  [
    "the extra web sign-in is half set up",
    (mac) =>
      mac.files.set(
        "/repo/apps/web/.env.local",
        "AUTH0_DOMAIN=tenant.example.invalid\nAUTH0_SECRET=hidden-value\n"
      ),
    ["phone-access.sign-in incomplete"],
    /no value for AUTH0_CLIENT_ID, AUTH0_CLIENT_SECRET, APP_BASE_URL, EIDO_OWNER_EMAIL$/,
  ],
  [
    "the extra web sign-in does not know eido's address",
    (mac) =>
      mac.files.set(
        "/repo/apps/web/.env.local",
        [
          "AUTH0_DOMAIN=a",
          "AUTH0_CLIENT_ID=b",
          "AUTH0_CLIENT_SECRET=hidden-value",
          "AUTH0_SECRET=hidden-value",
          "APP_BASE_URL=http://localhost:3000",
          "EIDO_OWNER_EMAIL=owner@example.com",
        ].join("\n")
      ),
    ["phone-access.sign-in wrong-address"],
  ],
  // Updates
  [
    "a newer eido was pulled and does not run yet",
    (mac) => {
      mac.files.set(`${RUN}/running-commit`, `${"a".repeat(40)}\n`)
      mac.runs.set("git -C /repo rev-parse HEAD", ok(`${"b".repeat(40)}\n`))
    },
    ["updates.version not-running"],
    /this checkout is at bbbbbbb, eido runs aaaaaaa/,
  ],
  [
    "the last update went back",
    (mac) => update(mac, seen({ result: "went_back", why: "did_not_start" })),
    ["updates.last went-back"],
    /did_not_start/,
  ],
  [
    "the last update is stuck, even after the owner saw it",
    (mac) => update(mac, seen({ result: "stuck", seen: true })),
    ["updates.last stuck"],
  ],
  [
    "the app cannot install an update",
    (mac) => update(mac, { blocked: "no_login_agent" }),
    ["updates.install no-login-agent"],
  ],
]

describe("one broken thing on an install that works", () => {
  it.each(BROKEN)("%s", async (_state, change, expected, technical) => {
    const mac = installed()
    change(mac)
    const { codes, found, unchecked } = await look(mac)
    expect(unchecked).toEqual([])
    expect(codes).toEqual(expected)
    const [first = ""] = expected
    const seenThere = found.find(({ fact }) => first.startsWith(fact.check))
    if (technical !== undefined) expect(seenThere?.technical).toMatch(technical)
    expect(seenThere?.technical ?? "").not.toContain("hidden-value")
  })

  it("says nothing of an update that went back once the owner has seen it, or of a daily look that is off", async () => {
    const mac = installed()
    update(mac, {
      daily: false,
      ...seen({ result: "went_back", why: "unknown", seen: true }),
    })
    expect((await look(mac)).codes).toEqual([])
  })

  it("forgets after a day that a setting was put back", async () => {
    const mac = installed()
    mac.files.set(`${RUN}/setting-put-back`, "why\n")
    mac.modified.set(`${RUN}/setting-put-back`, NOW - DAY)
    expect((await look(mac)).codes).toEqual([])
  })
})

describe("things that are only offered", () => {
  it.each([
    ["Bridge was never opened", () => undefined, "installed"],
    [
      "Bridge is used without eido",
      (mac: FakeMac) =>
        mac.files.set(
          `${HOME}/Library/Application Support/protonmail/bridge-v3/vault.enc`,
          ""
        ),
      "opened",
    ],
    [
      "Bridge is not there",
      (mac: FakeMac) => mac.files.delete(BRIDGE),
      "missing",
    ],
  ])("%s", async (_name, change, code) => {
    const mac = installed()
    mac.files.delete(`${AGENTS}/com.eido.proton-bridge.plist`)
    change(mac)
    const { facts, codes } = await look(mac)
    expect(facts).toContainEqual({ check: "proton-mail.bridge", code })
    expect(codes).toEqual([])
  })

  it("notices a relay that answers before its address is set", async () => {
    const mac = installed()
    without(mac, "EIDO_ASSISTANT_RELAY_URL")
    const relay = async () =>
      (await look(mac)).facts.find(({ check }) => check === "claude.relay")
        ?.code
    expect(await relay()).toBe("answering")
    mac.web.clear()
    expect(await relay()).toBe("off")
  })
})

describe("the relay that is installed", () => {
  const SCRIPTS = "/home/u/dev/eido/packages/relay/deploy/macos"
  const SHIPPED = "/repo/packages/relay/dist/mcp-relay.mjs"
  const BUILT = "7".repeat(64)
  /** An install whose relay runs the bundle `installed`, beside a build of `BUILT`. */
  const withRelay = (installedHash?: string) => {
    const mac = installed()
    mac.files.set(
      `${AGENTS}/com.mac-mcp-relay.mac.colima.plist`,
      `<string>${SCRIPTS}/relay-watchdog.sh</string>`
    )
    mac.files.set(
      `${SCRIPTS}/instances/mac/host.env`,
      `AGENT_PORT=23917\n${installedHash === undefined ? "" : `BUNDLE=${installedHash}\n`}`
    )
    mac.files.set(SHIPPED, "")
    mac.hashes.set(SHIPPED, BUILT)
    return mac
  }

  it("is noticed when it holds another bundle than this version, until it is updated", async () => {
    const mac = withRelay("3".repeat(64))
    const before = await look(mac)
    expect(before.codes).toEqual(["claude.relay-build different"])
    const [found] = before.found.filter(
      ({ fact }) => fact.check === "claude.relay-build"
    )
    expect(found?.technical).toBe(
      `the relay run from ${SCRIPTS} holds bundle 3333333, this eido ships 7777777`
    )
    expect(
      problems(FEATURES, before.facts).map(({ level, fix }) => [level, fix])
    ).toEqual([
      [
        "note",
        {
          kind: "terminal",
          label: "Update the relay",
          command: "pnpm relay:update",
        },
      ],
    ])

    mac.files.set(
      `${SCRIPTS}/instances/mac/host.env`,
      `AGENT_PORT=23917\nBUNDLE=${BUILT}\n`
    )
    expect((await look(mac)).codes).toEqual([])
  })

  it.each([
    ["the relay says nothing of its bundle", () => withRelay()],
    [
      "this eido has built none",
      () => {
        const mac = withRelay("3".repeat(64))
        mac.files.delete(SHIPPED)
        return mac
      },
    ],
    ["no relay runs from this Mac", () => installed()],
  ])("is not compared when %s", async (_name, make) => {
    const { facts } = await look(make())
    expect(facts).toContainEqual({ check: "claude.relay-build", code: "off" })
  })

  it("is not mentioned while the relay does not answer", async () => {
    const mac = withRelay("3".repeat(64))
    mac.web.delete("http://127.0.0.1:23917/agent/poll")
    expect((await look(mac)).codes).toEqual(["claude.relay not-answering"])
  })
})

describe("the Messages reader", () => {
  const code = async (mac: FakeMac) =>
    (await look(mac)).facts.find(({ check }) => check === "messages.reader")
      ?.code
  const doctor = (result: unknown) => reply({ ok: true, result })
  const counts = { chats: 1, messages: 2, handles: 3, attachments: 4 }

  it.each([
    [{ kind: "down", detail: "ECONNREFUSED" } as const, "not-running"],
    [{ kind: "denied" } as const, "not-running"],
    [{ kind: "malformed" } as const, "older"],
    [reply({ ok: "yes" }), "older"],
    [reply({ ok: false, code: "not_permitted" }), "not-running"],
    [doctor({ fullDiskAccess: true }), "older"],
    // Without a word on Contacts it is from before eido showed names.
    [doctor({ fullDiskAccess: false, counts: null }), "older"],
    [doctor({ fullDiskAccess: true, counts }), "older"],
    [
      doctor({ fullDiskAccess: false, counts: null, contacts: "not_asked" }),
      "no-access",
    ],
    [
      doctor({ fullDiskAccess: true, counts: null, contacts: "denied" }),
      "new-layout",
    ],
    [doctor({ fullDiskAccess: true, counts, contacts: "granted" }), "ready"],
  ])("takes %j for %s", async (answer, expected) => {
    const mac = installed()
    mac.reader = answer
    expect(await code(mac)).toBe(expected)
  })

  it.each([
    [{ contacts: "granted" }, "on"],
    [{ contacts: "denied" }, "denied"],
    [{ contacts: "not_asked" }, "not-asked"],
    [{}, undefined],
  ])("says of names, when the reader says %j: %s", async (said, expected) => {
    const mac = installed()
    for (const access of [
      { fullDiskAccess: true, counts },
      { fullDiskAccess: false, counts: null },
    ]) {
      mac.reader = doctor({ ...access, ...said })
      const { facts } = await look(mac)
      expect(facts.find(({ check }) => check === "messages.names")?.code).toBe(
        expected
      )
    }
  })

  it("is not a problem on a Mac that never had it", async () => {
    const mac = installed()
    mac.reader = { kind: "absent" }
    mac.files.delete(`${AGENTS}/com.eido.messages.reader.plist`)
    expect(await code(mac)).toBe("missing")
  })

  it("passes on nothing but two counts", async () => {
    const mac = installed()
    mac.reader = doctor({ fullDiskAccess: true, counts, text: "private" })
    const found = (await look(mac)).found.find(
      ({ fact }) => fact.check === "messages.reader"
    )
    expect(JSON.stringify(found)).not.toContain("private")
  })
})

describe("how it looks", () => {
  it("is not held up by commands that never answer", async () => {
    const mac = installed()
    for (const command of ["tailscale", "security", "launchctl", "git"])
      mac.hangs.add(command)
    const { bounded } = await import("./probe.ts")
    mac.probe.exec = bounded(mac.probe.exec, 20)
    const from = Date.now()
    const { codes, unchecked } = await look(mac)
    expect(Date.now() - from).toBeLessThan(3_000)
    expect(unchecked).toEqual([])
    expect(codes).toContain("phone-access.tailscale stopped")
    expect(codes).toContain("mac.login-agent not-loaded")
  })

  it("a check that breaks hides no other, except before a start, which it stops", async () => {
    const mac = installed()
    mac.stats.delete(KEYCHAIN)
    mac.probe.files = {
      ...mac.probe.files,
      list: () => [],
      stat: (path) => {
        if (path === KEYCHAIN) throw new Error("EIO")
        return mac.stats.get(path)
      },
    }
    const { unchecked, facts } = await look(mac)
    expect(unchecked).toEqual(["keychain: EIO"])
    expect(facts).toContainEqual({ check: "mac.node", code: "ok" })
    await expect(look(mac, { kind: "start" })).rejects.toThrow("EIO")
  })

  it("before a start asks only what a start needs, and reads the model's size alone", async () => {
    const mac = installed()
    mac.hashes.delete(MODEL)
    const { found, codes } = await look(mac, { kind: "start" })
    expect(codes).toEqual([])
    expect(found.map(({ fact }) => fact.check)).not.toContain("backup.setup")
    expect(mac.calls.join("\n")).not.toMatch(/fdesetup|serve status|-axo/)
    mac.stats.set(MODEL, { isFile: true, mode: 0o100644, size: 12 })
    const short = await look(mac, { kind: "start" })
    expect(
      short.found.filter(({ stopsStart }) => stopsStart === true)
    ).toHaveLength(1)
  })

  it("for the app puts nothing on the Mac's screen", async () => {
    const mac = installed()
    mac.runs.delete(storedLine)
    await look(mac, { kind: "look" })
    expect(mac.calls).not.toContain(infoLine)
  })

  it("--no-serve leaves Tailscale and the short address's target out of it", async () => {
    const mac = installed()
    mac.runs.delete("tailscale status --json")
    const { facts } = await look(mac, { serve: false })
    expect(facts.map(({ check }) => check)).not.toContain(
      "phone-access.tailscale"
    )
    expect(mac.calls.filter((line) => line.startsWith("tailscale"))).toEqual([])
  })

  it("off macOS checks what is there, and offers nothing that needs a Mac", async () => {
    const mac = installed()
    const root = `${HOME}/.local/share/eido-dev`
    mac.probe.platform = "linux"
    mac.probe.env = {
      EIDO_DEV_VAULT: "1",
      EIDO_GATE_VAULT_FILE: `${root}/gate/vault.json`,
    }
    const { facts, unchecked } = await look(mac)
    expect(unchecked).toEqual([])
    expect(facts).toContainEqual({
      check: "vault.keychain",
      code: "test-vault",
    })
    expect(facts).toContainEqual({
      check: "mac.login-agent",
      code: "not-here",
    })
    expect(facts.map(({ check }) => check).join()).not.toMatch(
      /filevault|apple|messages|proton-mail\.bridge|backup|shortcut/
    )
    expect(mac.calls.join("\n")).not.toMatch(/security|launchctl|fdesetup/)
    mac.probe.env = {}
    expect((await look(mac)).codes).toContain("vault.keychain missing")
  })

  it("on Windows reads netstat, and says that it does not check who can read stack.env", async () => {
    const mac = fresh()
    mac.probe.platform = "win32"
    mac.probe.home = "C:\\Users\\s"
    mac.probe.repoRoot = "D:\\eido"
    mac.probe.uid = undefined
    mac.runs.set(
      "netstat -ano -p TCP",
      ok("  TCP    0.0.0.0:3000      0.0.0.0:0    LISTENING    4120\r\n")
    )
    const { facts, codes, unchecked } = await look(mac, { serve: false })
    expect(unchecked).toEqual([])
    expect(codes).toContain("mac.ports taken")
    expect(facts).toContainEqual({
      check: "mac.settings",
      code: "not-checked",
    })
    expect(mac.calls.join("\n")).not.toContain("lsof")
  })
})

it("names what is damaged in the settings, and looks for no update meanwhile", async () => {
  const mac = installed()
  crash(mac, "gate")
  const names = ["EIDO_WEB_PORT", "line 2", "line 3", "line 4", "line 5"]
  const { facts, codes } = await look(
    mac,
    {},
    new SettingsError("damaged", "why", names)
  )
  // Nothing starts that part again until the settings are right.
  expect(codes.slice(0, 2)).toEqual([
    "mac.settings damaged",
    "mac.processes crashed",
  ])
  expect(facts).toContainEqual({
    check: "mac.settings",
    code: "damaged",
    detail: "EIDO_WEB_PORT, line 2, line 3 and 2 more",
  })
  expect(facts.filter(({ check }) => check.startsWith("updates."))).toEqual([])
})

it("says what core says is wrong while it runs, and nothing for a core that is well", async () => {
  const processes = async (answer: () => Response) => {
    const mac = installed()
    const { fetch } = mac.probe
    mac.probe.fetch = (url) =>
      url === "http://127.0.0.1:8789/healthz"
        ? Promise.resolve(answer())
        : fetch(url)
    const { found } = await look(mac)
    const { fact, technical } =
      found.find(({ fact: { check } }) => check === "mac.processes") ?? {}
    return [fact?.code, technical]
  }
  expect(
    await processes(() =>
      Response.json(
        { error: { code: "gate_unavailable", message: "half updated" } },
        { status: 503 }
      )
    )
  ).toEqual(["core-refuses", "half updated"])
  const well = ["running", "gate, core, web running"]
  expect(await processes(() => Response.json({ ok: true }))).toEqual(well)
  expect(await processes(() => new Response("busy", { status: 503 }))).toEqual(
    well
  )
})

describe("which model runs", () => {
  const choice = async (change: (mac: FakeMac) => unknown) => {
    const mac = installed()
    change(mac)
    const { found, codes } = await look(mac)
    const known = found.find(({ fact }) => fact.check === "model.choice")
    return { known, codes, facts: found.map(({ fact }) => fact) }
  }
  const forModel = (facts: Awaited<ReturnType<typeof choice>>["facts"]) => {
    // Everything else about the model was set up long ago.
    const records = ["download", "keep-running"].map((step) => ({
      step: `model/${step}`,
      version: 1,
      state: "done" as const,
      at: "2026-01-01T00:00:00Z",
    }))
    return forYou(featureViews(FEATURES, facts, records, DARWIN), records)
      .filter(({ feature }) => feature.id === "model")
      .map(({ step }) => step.id)
  }

  it("an update keeps the model an install had, says nothing is wrong and offers the smaller one once", async () => {
    const { known, codes, facts } = await choice(() => undefined)
    expect(known).toMatchObject({
      fact: { code: "before" },
      technical: "the profile is gemma-4-26b-a4b, the default gemma-4-e4b",
    })
    expect(codes).toEqual([])
    expect(forModel(facts)).toEqual(["smaller"])
    // The smaller one's file alone switches nothing, nor does it as the second model.
    expect((await choice(haveE4b)).known?.fact.code).toBe("before")
    const second = await choice((mac) => {
      mac.stats.delete(MODEL)
      haveE4b(mac)
      env(mac, { EIDO_LLAMA_SMALL_MODEL: "gemma-4-e4b" })
    })
    expect(second.known?.fact.code).toBe("before")
    // The launcher writes down what it runs, which is nobody's choice.
    const written = await choice((mac) =>
      env(mac, { EIDO_LLAMA_MODEL: "gemma-4-26b-a4b" })
    )
    expect(written.known?.fact.code).toBe("before")
    expect(forModel(written.facts)).toEqual(["smaller"])
  })

  it("nobody who runs another model, or starts with the smaller one, is asked", async () => {
    for (const [change, code] of [
      [
        (mac: FakeMac) => {
          const path = MODEL.replace(/[^/]+$/, "gpt-oss-20b-MXFP4.gguf")
          mac.stats.set(path, {
            isFile: true,
            mode: 0o100644,
            size: 12109566624,
          })
          mac.hashes.set(
            path,
            "27cd6c432c7672cb812a92f611cf3ba7bbc35928262bb1e1253ff4ee6ae35901"
          )
          env(mac, { EIDO_LLAMA_MODEL: "gpt-oss-20b" })
        },
        "yours",
      ],
      [
        (mac: FakeMac) => {
          mac.stats.delete(MODEL)
          haveE4b(mac)
        },
        "suggested",
      ],
    ] as const) {
      const { known, codes, facts } = await choice(change)
      expect(known?.fact.code).toBe(code)
      expect(codes).toEqual([])
      expect(forModel(facts)).toEqual([])
    }
  })

  it("a download that is under way needs no room twice", async () => {
    const { codes } = await choice((mac) => {
      mac.stats.delete(MODEL)
      const come = 5_000_000_000
      mac.free = 6 * 1024 ** 3 - come
      mac.stats.set(`${E4B}.partial`, {
        isFile: true,
        mode: 0o100644,
        size: come,
      })
    })
    // The disk is nearly full, and says so itself.
    expect(codes).toEqual(["mac.disk low", "model.file missing"])
  })
})

it("says whether invitations have an address to go to, by either setting", async () => {
  const address = async (env: Record<string, string>) => {
    const mac = installed()
    mac.probe.env = { ...mac.probe.env, ...env }
    const { found } = await look(mac)
    return found.find(({ fact }) => fact.check === "proton-calendar.address")
      ?.fact.code
  }
  expect(await address({})).toBe("off")
  expect(
    await address({ EIDO_PROTON_CALENDAR_OWNER_ADDRESS: "me@example.invalid" })
  ).toBe("set")
  expect(
    await address({
      EIDO_PROTON_CALENDAR_OWNER_ADDRESS: " ",
      EIDO_OWNER_ADDRESS: "me@example.invalid",
    })
  ).toBe("set")
})
