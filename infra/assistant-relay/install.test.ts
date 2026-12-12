import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

const HERE = import.meta.dirname

/** A fake mac-mcp-relay checkout whose installers record their arguments, one per line. */
function fakeRelay(options: { upstream?: boolean } = {}): {
  src: string
  home: string
  instances: string
  argsOf: (script: string) => string[] | undefined
} {
  const root = mkdtempSync(join(tmpdir(), "eido-relay-"))
  const src = join(root, "mac-mcp-relay")
  const home = join(root, "home")
  const macos = join(src, "deploy", "macos")
  mkdirSync(macos, { recursive: true })
  mkdirSync(join(src, "src", "relay"), { recursive: true })
  mkdirSync(home)
  writeFileSync(join(src, "src", "relay", "config.ts"), "MCP_RELAY_SCOPE\n")
  writeFileSync(join(macos, "common.sh"), "")
  for (const script of ["install.sh", "uninstall.sh"]) {
    const takes =
      options.upstream === false
        ? "# --instance NAME"
        : "# --instance NAME --upstream NAME --remove-upstream NAME"
    const path = join(macos, script)
    writeFileSync(
      path,
      `#!/usr/bin/env bash\n${takes}\nprintf '%s\\n' "$@" > "${join(root, script)}.args"\n`
    )
    chmodSync(path, 0o755)
  }
  const argsOf = (script: string): string[] | undefined => {
    try {
      return readFileSync(join(root, `${script}.args`), "utf8")
        .trimEnd()
        .split("\n")
    } catch {
      return undefined
    }
  }
  return { src, home, instances: join(macos, "instances"), argsOf }
}

function gateway(instances: string, name: string, upstreams: string): void {
  mkdirSync(join(instances, name), { recursive: true })
  writeFileSync(
    join(instances, name, "relay.env"),
    `MCP_RELAY_UPSTREAMS=${upstreams}\n`
  )
}

function run(
  script: "install.sh" | "uninstall.sh",
  home: string,
  args: string[]
): { status: number | null; stderr: string } {
  const result = spawnSync("bash", [join(HERE, script), ...args], {
    encoding: "utf8",
    // The scripts' own settings are cleared, so the machine running the tests can't steer them.
    env: {
      ...process.env,
      HOME: home,
      DRY_RUN: "1",
      MCP_RELAY_INSTANCES_DIR: undefined,
      EIDO_RELAY_PUBLIC_PORT: undefined,
      EIDO_RELAY_AGENT_PORT: undefined,
    },
  })
  return { status: result.status, stderr: result.stderr }
}

const PURPOSE =
  "see what eido shows it and propose changes you approve with your passkey"

describe.skipIf(process.platform === "win32")(
  "assistant-relay install.sh",
  () => {
    it("adds eido to the gateway mac as an upstream", () => {
      const relay = fakeRelay()
      gateway(relay.instances, "mac", "things")
      const result = run("install.sh", relay.home, [
        "--relay-src",
        relay.src,
        "--agent-token-hash",
        "ab",
      ])
      expect(result.status).toBe(0)
      expect(relay.argsOf("install.sh")).toEqual([
        "--instance",
        "mac",
        "--upstream",
        "eido",
        "--upstream-label",
        "eido",
        "--upstream-purpose",
        PURPOSE,
        "--agent-token-hash",
        "ab",
      ])
    })

    it("takes over eido's own relay when its VM is still there", () => {
      const relay = fakeRelay()
      gateway(relay.instances, "mac", "things")
      mkdirSync(join(relay.home, ".colima", "eido-relay"), { recursive: true })
      const result = run("install.sh", relay.home, ["--relay-src", relay.src])
      expect(result.status).toBe(0)
      expect(relay.argsOf("install.sh")?.slice(0, 4)).toEqual([
        "--instance",
        "mac",
        "--import-from",
        "eido",
      ])
    })

    it("does not take it over twice", () => {
      const relay = fakeRelay()
      mkdirSync(join(relay.home, ".colima", "eido-relay"), { recursive: true })
      gateway(relay.instances, "mac", "things,eido")
      expect(
        run("install.sh", relay.home, ["--relay-src", relay.src]).status
      ).toBe(0)
      expect(relay.argsOf("install.sh")).not.toContain("--import-from")

      const other = fakeRelay()
      mkdirSync(join(other.home, ".colima", "eido-relay"), { recursive: true })
      gateway(other.instances, "mac", "things")
      mkdirSync(join(other.instances, "eido"), { recursive: true })
      writeFileSync(join(other.instances, "eido", "taken-over-by"), "home\n")
      expect(
        run("install.sh", other.home, ["--relay-src", other.src]).status
      ).toBe(0)
      expect(other.argsOf("install.sh")).not.toContain("--import-from")
    })

    it("joins the gateway named by --gateway", () => {
      const relay = fakeRelay()
      gateway(relay.instances, "home", "things")
      expect(
        run("install.sh", relay.home, [
          "--relay-src",
          relay.src,
          "--gateway",
          "home",
        ]).status
      ).toBe(0)
      expect(relay.argsOf("install.sh")?.slice(0, 2)).toEqual([
        "--instance",
        "home",
      ])
    })

    it("stops when there is no gateway yet, unless ports start a new one", () => {
      const relay = fakeRelay()
      const missing = run("install.sh", relay.home, ["--relay-src", relay.src])
      expect(missing.status).toBe(1)
      expect(missing.stderr).toMatch(/no gateway "mac"/)
      expect(relay.argsOf("install.sh")).toBeUndefined()

      const fresh = run("install.sh", relay.home, [
        "--relay-src",
        relay.src,
        "--public-port",
        "27481",
      ])
      expect(fresh.status).toBe(0)
      expect(relay.argsOf("install.sh")).toContain("27481")
    })

    it("refuses a relay checkout that has no gateway", () => {
      const relay = fakeRelay({ upstream: false })
      gateway(relay.instances, "mac", "things")
      const result = run("install.sh", relay.home, ["--relay-src", relay.src])
      expect(result.status).toBe(1)
      expect(result.stderr).toMatch(/cannot add an upstream/)
    })

    it("refuses options it sets itself", () => {
      const relay = fakeRelay()
      gateway(relay.instances, "mac", "things")
      for (const option of [
        "--instance",
        "--scope",
        "--upstream",
        "--import-from",
      ]) {
        const result = run("install.sh", relay.home, [
          "--relay-src",
          relay.src,
          option,
          "x",
        ])
        expect(result.status).toBe(1)
      }
      expect(relay.argsOf("install.sh")).toBeUndefined()
    })

    it("installs eido's own relay with --own-relay, as before the gateway", () => {
      const relay = fakeRelay()
      mkdirSync(join(relay.instances, "eido"), { recursive: true })
      writeFileSync(join(relay.instances, "eido", "taken-over-by"), "mac\n")
      const result = run("install.sh", relay.home, [
        "--relay-src",
        relay.src,
        "--own-relay",
      ])
      expect(result.status).toBe(0)
      expect(result.stderr).toMatch(/\+ rm -f .*eido\/taken-over-by/)
      expect(relay.argsOf("install.sh")).toEqual([
        "--instance",
        "eido",
        "--public-port",
        "27491",
        "--agent-port",
        "23927",
        "--funnel-port",
        "10000",
        "--service-name",
        "eido",
        "--scope",
        "eido",
        "--consent-purpose",
        PURPOSE,
      ])
    })
  }
)

describe.skipIf(process.platform === "win32")(
  "assistant-relay uninstall.sh",
  () => {
    it("takes eido off the gateway", () => {
      const relay = fakeRelay()
      expect(
        run("uninstall.sh", relay.home, ["--relay-src", relay.src]).status
      ).toBe(0)
      expect(relay.argsOf("install.sh")).toEqual([
        "--instance",
        "mac",
        "--remove-upstream",
        "eido",
      ])
      expect(relay.argsOf("uninstall.sh")).toBeUndefined()
    })

    it("refuses --purge on a gateway", () => {
      const relay = fakeRelay()
      const result = run("uninstall.sh", relay.home, [
        "--relay-src",
        relay.src,
        "--purge",
      ])
      expect(result.status).toBe(1)
      expect(relay.argsOf("install.sh")).toBeUndefined()
    })

    it("removes eido's own relay with --own-relay", () => {
      const relay = fakeRelay()
      expect(
        run("uninstall.sh", relay.home, [
          "--relay-src",
          relay.src,
          "--own-relay",
          "--purge",
        ]).status
      ).toBe(0)
      expect(relay.argsOf("uninstall.sh")).toEqual([
        "--instance",
        "eido",
        "--purge",
      ])
    })
  }
)
