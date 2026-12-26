import { execFile, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { hostProbe, main } from "./cli.ts"
import type { ProcessSpec } from "./config.ts"
import { keychainFact } from "./facts/vault.ts"
import {
  CREATE_SCRIPT,
  STORE_SCRIPT,
  UNLOCK_SERVICE,
  loginKeychain,
  storePassphrase,
  storeRefusal,
  withKeychainUnlock,
  type StoreDeps,
} from "./keychain-unlock.ts"
import { KEYCHAIN, ok, world } from "./test-support.ts"
import { zshTests } from "../zsh.test-support.ts"

// Nothing here reads or changes the login keychain or the owner's gate keychain: the scripts run
// against a fake `security`, or against throwaway keychains in a temporary directory.

const PASSPHRASE = 'synthetic pass "with" \\ $quotes;'
const LOGIN = "/home/u/Library/Keychains/login.keychain-db"

const spec: ProcessSpec = {
  name: "gate",
  cwd: "/repo/packages/gate",
  command: "/bin/node",
  args: ["--import", "./src/ts-hooks.ts", "./src/main.ts"],
  env: { EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN },
  port: 8791,
  healthUrl: "http://127.0.0.1:8791/passkey/status",
  marker: "src/main.ts",
  readyTimeoutMs: 1000,
}
const mac = { platform: "darwin", home: "/home/u" } as const

describe("withKeychainUnlock", () => {
  it("runs the macOS gate through the launcher, naming the item by the gate keychain's path", () => {
    const wrapped = withKeychainUnlock(spec, mac)
    expect(wrapped.command).toBe("/bin/zsh")
    expect(wrapped.args.slice(3)).toEqual([
      "eido-gate-unlock",
      "/usr/bin/security",
      UNLOCK_SERVICE,
      KEYCHAIN,
      LOGIN,
      "/bin/node",
      "--import",
      "./src/ts-hooks.ts",
      "./src/main.ts",
    ])
    expect(wrapped.env).toEqual(spec.env)
  })

  it.each([
    ["another process", { ...spec, name: "core" as const }, mac],
    ["a gate with the file vault", { ...spec, env: {} }, mac],
    ["another platform", spec, { ...mac, platform: "linux" as const }],
  ])("leaves %s as it is", (_name, given, input) => {
    expect(withKeychainUnlock(given, input)).toBe(given)
  })
})

describe("the stack's gate", () => {
  async function started(mode: "prod" | "dev") {
    const w = world()
    expect(await main([mode, "--background"], w.deps)).toBe(0)
    return w.procs.map((proc) => [proc.spec.name, proc.spec.command])
  }

  it("is launched through the unlock launcher by prod, and only the gate is", async () => {
    expect(await started("prod")).toEqual([
      ["gate", "/bin/zsh"],
      ["core", "/bin/node"],
      ["web", expect.not.stringContaining("zsh")],
    ])
  })

  it("is launched as before by dev, whose watcher restarts it with stdin already read", async () => {
    expect((await started("dev"))[0]).toEqual(["gate", "/bin/node"])
  })
})

describe("keychainFact", () => {
  async function check(
    settings: string,
    options: {
      stored?: boolean
      unlocking?: boolean
      code?: number
      kind?: "full" | "look" | "start"
      running?: boolean
    } = {}
  ) {
    const w = world()
    const calls: string[] = []
    const exec: typeof w.deps.exec = (command, args) => {
      expect(command).toBe("security")
      calls.push(args[0] ?? "")
      if (args[0] === "find-generic-password")
        return Promise.resolve(
          options.stored === true ? ok() : { ...ok(), code: 44 }
        )
      return Promise.resolve({
        code: options.code ?? 0,
        stdout: "",
        stderr: `Keychain "${KEYCHAIN}" ${settings}\n`,
      })
    }
    const found = await keychainFact(
      { ...hostProbe(w.deps), exec },
      {
        kind: options.kind ?? "full",
        unlocking: options.unlocking ?? false,
        running: options.running ?? true,
      }
    )
    return { code: found.fact.code, stops: found.stopsStart === true, calls }
  }

  it.each(["lock-on-sleep timeout=300s", "timeout=300s", "lock-on-sleep"])(
    "says the keychain can lock by itself when it has %s",
    async (settings) => {
      expect(await check(settings)).toMatchObject({
        code: "can-lock",
        stops: false,
      })
    }
  )

  it("is fine when auto-lock is off and the passphrase is stored", async () => {
    expect((await check("no-timeout", { stored: true })).code).toBe("ready")
    expect(await check("no-timeout")).toMatchObject({
      code: "no-passphrase",
      stops: false,
    })
  })

  it.each([
    ["a start that unlocks it itself", { unlocking: true, code: 36 }],
    ["the supervisor's look", { kind: "look" as const, code: 36 }],
    ["a stopped eido", { running: false, code: 36 }],
  ])(
    "for %s asks no locked keychain, so no dialog can open",
    async (_name, options) => {
      expect(await check("", { ...options, stored: true })).toEqual({
        code: "ready",
        stops: false,
        calls: ["find-generic-password"],
      })
    }
  )

  it("tells the supervisor that no passphrase is stored, without asking the keychain", async () => {
    expect(await check("", { kind: "look", code: 36 })).toEqual({
      code: "no-passphrase",
      stops: false,
      calls: ["find-generic-password"],
    })
  })

  it.each([
    ["nothing is stored", { stored: false, unlocking: true }],
    ["this start does not unlock", { stored: true, unlocking: false }],
    // `stack:dev`, with nothing running yet.
    [
      "this start does not unlock and is the first",
      {
        stored: true,
        unlocking: false,
        running: false,
        kind: "start" as const,
      },
    ],
  ])("stops at a locked keychain when %s", async (_name, options) => {
    expect(await check("", { ...options, code: 36 })).toMatchObject({
      code: "locked",
      stops: true,
    })
  })
})

function storeDeps(change: Partial<StoreDeps> = {}) {
  const errors: string[] = []
  const runs: { command: string; args: readonly string[] }[] = []
  const deps: StoreDeps = {
    platform: "darwin",
    env: { EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN },
    home: "/home/u",
    files: { stat: () => ({ isFile: true, mode: 0o100600, size: 1 }) },
    interactive: (command, args) => {
      runs.push({ command, args })
      return Promise.resolve(0)
    },
    err: (line) => errors.push(line),
    ...change,
  }
  return { deps, errors, runs }
}
const ownFolder = (path: string) => path.slice(0, path.lastIndexOf("/"))

describe("stack:keychain", () => {
  it("runs the store script on the gate keychain and the login keychain, with no secret in its arguments", async () => {
    const { deps, runs } = storeDeps()
    expect(await storePassphrase(deps, ownFolder)).toBe(0)
    expect(runs).toEqual([
      {
        command: "/bin/zsh",
        args: [
          "-f",
          "-c",
          STORE_SCRIPT,
          "eido-keychain",
          "/usr/bin/security",
          KEYCHAIN,
          LOGIN,
          UNLOCK_SERVICE,
        ],
      },
    ])
  })

  it.each([
    ["off macOS", { platform: "linux" as const }, "macOS only"],
    [
      "in the plane split",
      {
        env: {
          EIDO_STACK_PLANE: "split",
          EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN,
        },
      },
      "host keychain",
    ],
    ["with no keychain setting", { env: {} }, "stack:setup"],
    [
      "with a relative path, which security would look up among its own keychains",
      { env: { EIDO_GATE_KEYCHAIN_PATH: "login.keychain-db" } },
      "absolute path",
    ],
    [
      "for the login keychain",
      { env: { EIDO_GATE_KEYCHAIN_PATH: LOGIN } },
      "login or System",
    ],
    [
      "for the System keychain",
      {
        env: {
          EIDO_GATE_KEYCHAIN_PATH: "/Library/Keychains/System.keychain",
        },
      },
      "login or System",
    ],
    [
      "for a file others can read",
      { files: { stat: () => ({ isFile: true, mode: 0o100644, size: 1 }) } },
      "permissions",
    ],
    [
      "for a missing file or a link",
      { files: { stat: () => undefined } },
      "permissions",
    ],
  ])("refuses %s and runs nothing", async (_name, change, message) => {
    const { deps, errors, runs } = storeDeps(change)
    expect(await storePassphrase(deps, ownFolder)).toBe(1)
    expect(errors.join()).toContain(message)
    expect(runs).toEqual([])
  })

  it("refuses when the directory cannot be resolved, and sees through its case", () => {
    const { deps } = storeDeps()
    expect(storeRefusal(deps, () => undefined)).toContain("login or System")
    expect(storeRefusal(deps, () => "/HOME/u/library/keychains")).toContain(
      "login or System"
    )
  })

  it("is what `stack keychain` runs", async () => {
    const w = world({ env: {} })
    expect(await main(["keychain"], w.deps)).toBe(1)
    expect(w.err.join()).toContain("EIDO_GATE_KEYCHAIN_PATH")
  })
})

type Run = { code: number | null; out: string; err: string }

function run(
  command: string,
  args: readonly string[],
  stdin = "",
  cwd?: string
): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      stdio: "pipe",
      env: { PATH: "/usr/bin:/bin" },
      ...(cwd === undefined ? {} : { cwd }),
    })
    const got = { out: "", err: "" }
    child.stdout.on("data", (chunk: Buffer) => (got.out += chunk.toString()))
    child.stderr.on("data", (chunk: Buffer) => (got.err += chunk.toString()))
    child.stdin.on("error", () => undefined)
    child.stdin.end(stdin)
    child.on("close", (code) => resolve({ code, ...got }))
  })
}

/** What the launched program sees: its pid, arguments, environment and standard input. */
const REPORT = `let s="";process.stdin.on("data",c=>s+=c).on("end",()=>console.log(JSON.stringify({pid:process.pid,argv:process.argv,env:process.env,stdin:s})))`

const LAUNCH = String.raw`set -u
ulimit -c 0
security=$1 service=$2 account=$3 login=$4
shift 4
if pass=$("$security" find-generic-password -s "$service" -a "$account" -w "$login" </dev/null 2>/dev/null) && [[ -n "$pass" ]]; then
  export EIDO_GATE_KEYCHAIN_UNLOCK=stdin
  print -rn -- "$pass" | exec "$@"
else
  exec "$@" </dev/null
fi`

const STORE = String.raw`set -u
umask 077
ulimit -c 0
export LC_ALL=C
security=$1 keychain=$2 login=$3 service=$4
fail() { print -u2 -r -- "stack:keychain: $1"; exit 1 }
quote() { REPLY=${"${"}1//\\/\\\\}; REPLY="\"${"${"}REPLY//\"/\\\"}\"" }
run() { print -r -- "$1" | "$security" -i >/dev/null }
print -u2 -n -r -- 'Gate keychain passphrase: '
IFS= read -rs pass || fail 'No passphrase was read. Nothing changed.'
print -u2
[[ -n "$pass" ]] || fail 'The passphrase is empty. Nothing changed.'
(( ${"${"}#pass} <= 256 )) || fail 'The passphrase is longer than 256 characters. Nothing changed.'
[[ "$pass" != *[^\ -~]* ]] || fail 'Use printable ASCII only. Nothing changed.'
quote "$pass"; p=$REPLY
quote "$keychain"; k=$REPLY
quote "$login"; l=$REPLY
quote "$security"; t=$REPLY
run "set-keychain-password -o $p -p $p $k" || fail 'The gate keychain did not accept that passphrase. Nothing changed.'
run "unlock-keychain -p $p $k" || fail 'The gate keychain could not be unlocked. Nothing was stored.'
run "set-keychain-settings $k" || fail 'Auto-lock could not be turned off. Nothing was stored.'
run "add-generic-password -U -a $k -s $service -T $t -w $p $l" || fail 'Auto-lock is off until the next lock or reboot, but the passphrase was not stored in the login keychain.'
print -r -- 'Stored in your login keychain. The gate keychain is unlocked with auto-lock off; the next pnpm stack:prod unlocks it by itself.'`

const CREATE = String.raw`set -u
umask 077
ulimit -c 0
export LC_ALL=C
security=$1 keychain=$2 login=$3 service=$4
fail() { print -u2 -r -- "stack:keychain: $1"; exit 1 }
quote() { REPLY=${"${"}1//\\/\\\\}; REPLY="\"${"${"}REPLY//\"/\\\"}\"" }
run() { print -r -- "$1" | "$security" -i >/dev/null }
[[ ! -e "$keychain" ]] || fail 'There is a keychain already. Nothing changed.'
print -u2 -n -r -- 'New password for the keychain: '
IFS= read -rs pass || fail 'No password was read. Nothing changed.'
print -u2
[[ -n "$pass" ]] || fail 'The passphrase is empty. Nothing changed.'
(( ${"${"}#pass} <= 256 )) || fail 'The passphrase is longer than 256 characters. Nothing changed.'
[[ "$pass" != *[^\ -~]* ]] || fail 'Use printable ASCII only. Nothing changed.'
quote "$pass"; p=$REPLY
quote "$keychain"; k=$REPLY
quote "$login"; l=$REPLY
quote "$security"; t=$REPLY
print -u2 -n -r -- 'The same once more: '
IFS= read -rs again || fail 'No password was read. Nothing changed.'
print -u2
[[ "$pass" == "$again" ]] || fail 'The two were not the same. Nothing changed.'
run "create-keychain -p $p $k" || fail 'The keychain could not be created.'
chmod 600 "$keychain" || fail 'The keychain was created, but is not private to you.'
run "set-keychain-settings $k" || fail 'Auto-lock could not be turned off. Nothing was stored.'
run "add-generic-password -U -a $k -s $service -T $t -w $p $l" || fail 'Auto-lock is off until the next lock or reboot, but the passphrase was not stored in the login keychain.'
print -r -- 'Created, and stored in your login keychain, so eido opens it by itself.'`

// zsh is only on a Mac, and a script that zsh cannot read stops every first setup. This part of the
// two scripts means the same in bash, so it is held everywhere there is one.
describe.skipIf(!existsSync("/bin/bash"))("the scripts' quoting", () => {
  it.each([
    ["store", STORE_SCRIPT],
    ["create", CREATE_SCRIPT],
  ])(
    "%s: escapes what security would split a line at",
    async (_name, script) => {
      const line = script.split("\n").find((text) => text.startsWith("quote()"))
      const result = await run("/bin/bash", [
        "-c",
        `${(line ?? "").replace(/ \}$/, "; }")}\nquote "$1"; printf %s "$REPLY"`,
        "eido-keychain",
        String.raw`a "b" \c $d`,
      ])
      expect(result).toEqual({
        code: 0,
        out: String.raw`"a \"b\" \\c $d"`,
        err: "",
      })
    }
  )
})

// Written out, so that a change of a word, an escape or an order shows on every machine, and is run
// under zsh before the text here follows it.
describe("the scripts, word for word", () => {
  it("starting the gate", () => {
    expect(withKeychainUnlock(spec, mac).args[2]).toBe(LAUNCH)
  })
  it("storing a password", () => {
    expect(STORE_SCRIPT).toBe(STORE)
  })
  it("creating the keychain", () => {
    expect(CREATE_SCRIPT).toBe(CREATE)
  })
})

describe.skipIf(!zshTests)("the scripts under zsh", () => {
  let dir: string
  let security: string
  let log: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "eido-unlock-"))
    security = join(dir, "security")
    log = join(dir, "security.log")
    // Records each call's arguments, environment and stdin. `find` answers with the stored
    // value when there is one; a `-i` line naming the `fail` file's word exits 1.
    await writeFile(
      security,
      `#!/bin/sh
{ echo "ARGV $*"; env; } >> '${log}'
if [ "$1" = "-i" ]; then
  line=$(cat); printf 'STDIN %s\\n' "$line" >> '${log}'
  case "$line" in create-keychain*) : > '${dir}/new.keychain-db';; esac
  case "$line" in "$(cat '${dir}/fail' 2>/dev/null || echo never)"*) exit 1;; esac
  exit 0
fi
[ -f '${dir}/stored' ] || exit 44
cat '${dir}/stored'; echo
`
    )
    await chmod(security, 0o700)
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const launch = () => {
    const wrapped = withKeychainUnlock(
      {
        ...spec,
        command: process.execPath,
        args: ["-e", REPORT],
      },
      { ...mac, security }
    )
    return run(wrapped.command, wrapped.args)
  }
  const report = (result: Run) =>
    JSON.parse(result.out) as {
      argv: string[]
      env: Record<string, string>
      stdin: string
    }

  it("pipes a stored passphrase into the program's stdin and nowhere else", async () => {
    await writeFile(join(dir, "stored"), PASSPHRASE)
    const result = await launch()
    const seen = report(result)
    expect(seen.stdin).toBe(PASSPHRASE)
    expect(seen.env["EIDO_GATE_KEYCHAIN_UNLOCK"]).toBe("stdin")
    expect(JSON.stringify([seen.argv, seen.env])).not.toContain("synthetic")
    expect(await readFile(log, "utf8")).not.toContain("synthetic")
    expect(result.err).toBe("")
  }, 30_000)

  it("starts the program with no unlock setting and empty stdin when nothing is stored", async () => {
    const seen = report(await launch())
    expect(seen.stdin).toBe("")
    expect(seen.env).not.toHaveProperty("EIDO_GATE_KEYCHAIN_UNLOCK")
  }, 30_000)

  it("replaces itself with the program, so the stack's pid is the gate's", async () => {
    await writeFile(join(dir, "stored"), PASSPHRASE)
    const wrapped = withKeychainUnlock(
      { ...spec, command: process.execPath, args: ["-e", REPORT] },
      { ...mac, security }
    )
    const child = spawn(wrapped.command, wrapped.args, {
      stdio: ["ignore", "pipe", "ignore"],
    })
    let out = ""
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()))
    await new Promise((resolve) => child.on("close", resolve))
    expect((JSON.parse(out) as { pid: number }).pid).toBe(child.pid)
  }, 30_000)

  const store = (typed: string) =>
    run(
      "/bin/zsh",
      [
        "-f",
        "-c",
        STORE_SCRIPT,
        "eido-keychain",
        security,
        "/k/gate.keychain-db",
        "/h/login.keychain-db",
        UNLOCK_SERVICE,
      ],
      `${typed}\n`
    )
  const stdinLines = async () =>
    (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter((line) => line.startsWith("STDIN "))
  const QUOTED = '"synthetic pass \\"with\\" \\\\ $quotes;"'

  it("checks the passphrase, turns auto-lock off and stores it, all through security's stdin", async () => {
    const result = await store(PASSPHRASE)
    expect(result.code).toBe(0)
    expect(await stdinLines()).toEqual([
      `STDIN set-keychain-password -o ${QUOTED} -p ${QUOTED} "/k/gate.keychain-db"`,
      `STDIN unlock-keychain -p ${QUOTED} "/k/gate.keychain-db"`,
      'STDIN set-keychain-settings "/k/gate.keychain-db"',
      `STDIN add-generic-password -U -a "/k/gate.keychain-db" -s ${UNLOCK_SERVICE} -T "${security}" -w ${QUOTED} "/h/login.keychain-db"`,
    ])
    const elsewhere = (await readFile(log, "utf8"))
      .split("\n")
      .filter((line) => !line.startsWith("STDIN "))
    expect(elsewhere.join("\n")).not.toContain("synthetic")
    expect(result.out + result.err).not.toContain("synthetic")
  }, 30_000)

  it.each([
    ["set-keychain-password", "did not accept", 1],
    ["unlock-keychain", "could not be unlocked", 2],
    ["set-keychain-settings", "Auto-lock could not be turned off", 3],
    ["add-generic-password", "not stored", 4],
  ])(
    "stops at a failed %s, saying so without the passphrase",
    async (command, message, calls) => {
      await writeFile(join(dir, "fail"), command)
      const result = await store(PASSPHRASE)
      expect(result.code).toBe(1)
      expect(result.err).toContain(message)
      expect(result.out + result.err).not.toContain("synthetic")
      expect(await stdinLines()).toHaveLength(calls)
    },
    30_000
  )

  it.each([
    ["an empty entry", "", "empty"],
    ["a too long one", "x".repeat(257), "longer than 256"],
    ["one outside printable ASCII", "pässword", "printable ASCII"],
  ])(
    "refuses %s before security runs",
    async (_name, typed, message) => {
      const result = await store(typed)
      expect(result.code).toBe(1)
      expect(result.err).toContain(message)
      expect(await stdinLines()).toEqual([])
    },
    30_000
  )

  const created = () => join(dir, "new.keychain-db")
  const create = (...typed: string[]) =>
    run(
      "/bin/zsh",
      [
        "-f",
        "-c",
        CREATE_SCRIPT,
        "eido-keychain",
        security,
        created(),
        "/h/login.keychain-db",
        UNLOCK_SERVICE,
      ],
      typed.map((line) => `${line}\n`).join("")
    )

  it("creates the keychain with the password typed twice, private, and stores it, all through security's stdin", async () => {
    const result = await create(PASSPHRASE, PASSPHRASE)
    expect(result.code).toBe(0)
    expect(await stdinLines()).toEqual([
      `STDIN create-keychain -p ${QUOTED} "${created()}"`,
      `STDIN set-keychain-settings "${created()}"`,
      `STDIN add-generic-password -U -a "${created()}" -s ${UNLOCK_SERVICE} -T "${security}" -w ${QUOTED} "/h/login.keychain-db"`,
    ])
    expect((await stat(created())).mode & 0o777).toBe(0o600)
    expect(result.out + result.err).not.toContain("synthetic")
  }, 30_000)

  it.each([
    ["two different passwords", ["one", "two"], "not the same"],
    ["an empty one", [""], "empty"],
    ["no second one", ["one"], "No password was read"],
  ])(
    "refuses %s and creates nothing",
    async (_name, typed, message) => {
      const result = await create(...typed)
      expect(result.code).toBe(1)
      expect(result.err).toContain(message)
      expect(await stdinLines()).toEqual([])
    },
    30_000
  )

  it("never touches a keychain that is there", async () => {
    await writeFile(created(), "keep me")
    const result = await create(PASSPHRASE, PASSPHRASE)
    expect(result.code).toBe(1)
    expect(result.err).toContain("There is a keychain already")
    expect(await readFile(created(), "utf8")).toBe("keep me")
    expect(await stdinLines()).toEqual([])
  }, 30_000)
})

const SECURITY = "/usr/bin/security"

// Real `security` on throwaway keychains: one stands for the gate keychain, one for the login
// keychain. The launched program is the gate's own stdin unlock (packages/gate).
describe.skipIf(process.platform !== "darwin")("on real keychains", () => {
  let dir: string
  let gate: string
  let login: string
  const call = (args: string[]) =>
    new Promise<{ code: number; text: string }>((resolve) => {
      execFile(SECURITY, args, (error, stdout, stderr) =>
        resolve({
          code: error === null ? 0 : Number(error.code),
          text: stdout + stderr,
        })
      )
    })

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "eido-unlock-native-"))
    await mkdir(join(dir, "gate"))
    gate = join(dir, "gate", "gate.keychain-db")
    login = join(dir, "login.keychain-db")
    expect((await call(["create-keychain", "-p", PASSPHRASE, gate])).code).toBe(
      0
    )
    await chmod(gate, 0o600)
    expect((await call(["create-keychain", "-p", "other", login])).code).toBe(0)
    expect((await call(["set-keychain-settings", login])).code).toBe(0)
    expect(
      (await call(["set-keychain-settings", "-l", "-u", "-t", "300", gate]))
        .code
    ).toBe(0)
  }, 30_000)

  afterEach(async () => {
    await call(["delete-keychain", gate])
    await call(["delete-keychain", login])
    await rm(dir, { recursive: true, force: true })
  }, 30_000)

  const store = (typed: string) =>
    run(
      "/bin/zsh",
      [
        "-f",
        "-c",
        STORE_SCRIPT,
        "eido-keychain",
        SECURITY,
        gate,
        login,
        UNLOCK_SERVICE,
      ],
      `${typed}\n`
    )

  it("stores only a passphrase the gate keychain accepts", async () => {
    expect((await store("wrong")).code).toBe(1)
    const found = await call([
      "find-generic-password",
      "-s",
      UNLOCK_SERVICE,
      login,
    ])
    expect(found.code).toBe(44)
    expect((await call(["show-keychain-info", gate])).text).toContain(
      "timeout=300s"
    )
  }, 30_000)

  it("turns auto-lock off, then the gate's launcher unlocks the locked keychain with no prompt", async () => {
    expect((await store(PASSPHRASE)).code).toBe(0)
    expect((await call(["show-keychain-info", gate])).text).toContain(
      "no-timeout"
    )
    expect((await call(["lock-keychain", gate])).code).toBe(0)

    const root = join(import.meta.dirname, "..", "..")
    const source = (file: string) =>
      pathToFileURL(join(root, "packages", "gate", "src", file)).href
    const unlock = `const { unlockFromStdin } = await import(${JSON.stringify(source("internal/vault/keychain-unlock.ts"))}); await unlockFromStdin(${JSON.stringify(gate)}, process.stdin); console.log("unlocked")`
    const wrapped = withKeychainUnlock(
      {
        ...spec,
        command: process.execPath,
        args: [
          "--import",
          source("ts-hooks.ts"),
          "--input-type=module",
          "-e",
          unlock,
        ],
        env: { EIDO_GATE_KEYCHAIN_PATH: gate },
      },
      mac
    )
    // The launcher's login keychain argument, pointed at the throwaway one.
    const args = wrapped.args.map((arg) =>
      arg === loginKeychain(mac.home) ? login : arg
    )
    const result = await run(
      wrapped.command,
      args,
      "",
      join(root, "packages", "gate")
    )
    expect(result.err).not.toContain(PASSPHRASE)
    expect(result.out.trim()).toBe("unlocked")
    // Settings can only be read from an unlocked keychain without a dialog.
    expect((await call(["show-keychain-info", gate])).text).toContain(
      "no-timeout"
    )
  }, 60_000)
})
