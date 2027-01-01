import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

import { FEATURES, problems } from "@eido/schemas"
import { expect, test } from "vitest"

import { LABEL, renderPlist } from "./plist.ts"
import { testConfig } from "./test-support.ts"

const config = {
  ...testConfig("/data"),
  repository: "/Volumes/Backups & More/restic",
  logDir: "/Users/o/Library/Logs/eido",
}
const input = {
  config,
  env: {},
  home: "/Users/o",
  nodePath: "/opt/node/bin/node",
  binPath: "/repo/infra/backup/bin.ts",
}

test("runs `backup run` nightly at 03:15 and logs to the Eido log directory", () => {
  const plist = renderPlist(input)
  expect(plist).toContain(`<key>Label</key>\n  <string>${LABEL}</string>`)
  expect(plist).toContain("<key>Hour</key>\n    <integer>3</integer>")
  expect(plist).toContain("<key>Minute</key>\n    <integer>15</integer>")
  expect(plist).toContain(
    "<string>/opt/node/bin/node</string>\n    <string>--disable-warning=ExperimentalWarning</string>\n    <string>/repo/infra/backup/bin.ts</string>\n    <string>run</string>"
  )
  expect(plist).toContain(
    "<key>StandardOutPath</key>\n  <string>/Users/o/Library/Logs/eido/backup.log</string>"
  )
  expect(plist).toContain(
    "<key>StandardErrorPath</key>\n  <string>/Users/o/Library/Logs/eido/backup.log</string>"
  )
})

test("paths are XML-escaped", () => {
  expect(renderPlist(input)).toContain(
    "<string>/Volumes/Backups &amp; More/restic</string>"
  )
})

test("data-path overrides are carried over, and no passphrase variable ever is", () => {
  const plist = renderPlist({
    ...input,
    env: {
      EIDO_DATA_DIR: "/custom/core",
      RESTIC_PASSWORD: "synthetic-secret",
      RESTIC_PASSWORD_FILE: "/secret/file",
      RESTIC_PASSWORD_COMMAND: "cat /secret",
      EIDO_GATE_DATA_DIR: "",
    },
  })
  expect(plist).toContain(
    "<key>EIDO_DATA_DIR</key>\n    <string>/custom/core</string>"
  )
  expect(plist).not.toContain("EIDO_GATE_DATA_DIR")
  expect(plist).not.toMatch(/RESTIC_PASSWORD|synthetic-secret|\/secret/)
})

test.skipIf(!existsSync("/bin/bash"))(
  "the setup's command for it works on a Mac that has the job, and on one that has not",
  () => {
    const fix = problems(FEATURES, [
      { check: "backup.setup", code: "no-schedule" },
    ])[0]?.fix
    const command = fix?.kind === "terminal" ? fix.command : ""
    const home = mkdtempSync(join(tmpdir(), "eido-backup-"))
    const loaded = join(home, "loaded")
    const tool = (name: string, body: string) => {
      writeFileSync(join(home, name), `#!/bin/sh\n${body}\n`)
      chmodSync(join(home, name), 0o755)
    }
    tool("pnpm", 'echo "plist for $EIDO_BACKUP_REPO"')
    tool("sleep", "")
    // launchd refuses to load a label that is loaded, and to unload one that is not.
    tool(
      "launchctl",
      `echo "$1" >> '${home}/calls'
case $1 in
bootstrap) [ ! -e '${loaded}' ] && : > '${loaded}';;
bootout) rm '${loaded}' 2>/dev/null;;
kickstart) [ -e '${loaded}' ];;
esac`
    )
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true })
    try {
      const run = () =>
        spawnSync("/bin/bash", ["-c", command], {
          env: { HOME: home, PATH: `${home}${delimiter}/usr/bin:/bin` },
        }).status
      expect([run(), run()]).toEqual([0, 0])
      expect(readFileSync(join(home, "calls"), "utf8").split("\n")).toEqual([
        ...["bootout", "bootstrap", "kickstart"],
        ...["bootout", "bootstrap", "kickstart"],
        "",
      ])
      expect(
        readFileSync(
          join(home, "Library/LaunchAgents/com.eido.backup.plist"),
          "utf8"
        )
      ).toBe("plist for /Volumes/EidoBackup/restic\n")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  },
  30_000
)
