// The nightly backup (infra/backup): its password, its drive, its LaunchAgent and when it last
// worked. The split plane backs up from a root daemon the owner cannot look into (#782).
import { posix } from "node:path"

import { fact } from "@eido/schemas"

import {
  DEFAULT_REPOSITORY,
  KEYCHAIN,
  MAX_SNAPSHOT_AGE_HOURS,
  STAMP_FILE,
} from "../../backup/config.ts"
import { LABEL } from "../../backup/plist.ts"
import { planeOf } from "../config.ts"
import {
  day,
  plistEnv,
  plistPaths,
  reason,
  type Found,
  type HostProbe,
} from "./probe.ts"

const HOUR_MS = 60 * 60_000
/** Where Homebrew puts restic; the LaunchAgent looks in the same places. */
const RESTIC = ["/opt/homebrew/bin/restic", "/usr/local/bin/restic"]

const volumeOf = (repository: string): string | undefined =>
  /^\/Volumes\/[^/]+/.exec(repository)?.[0]

export async function backupFacts(probe: HostProbe): Promise<Found[]> {
  const { uid } = probe
  if (probe.platform !== "darwin" || uid === undefined) return []
  if (planeOf(probe.env) === "split") return []
  const plistPath = `${probe.home}/Library/LaunchAgents/${LABEL}.plist`
  const plist = probe.files.read(plistPath)
  const setup = (
    code: Parameters<typeof fact<"backup.setup">>[1],
    technical?: string
  ): Found => ({
    fact: fact("backup.setup", code),
    ...(technical === undefined ? {} : { technical }),
  })
  if (plist === undefined && !RESTIC.some(probe.files.exists))
    return [setup("off", "restic is not installed")]

  const password = await probe.exec("security", [
    "find-generic-password",
    "-s",
    KEYCHAIN.service,
    "-a",
    KEYCHAIN.account,
  ])
  if (password.code !== 0)
    return [
      setup(
        "no-password",
        `no ${KEYCHAIN.service} item in the login keychain: ${reason(password)}`
      ),
    ]

  const repository =
    (plist === undefined ? undefined : plistEnv(plist, "EIDO_BACKUP_REPO")) ??
    DEFAULT_REPOSITORY
  const volume = volumeOf(repository)
  const mounted = volume === undefined || probe.files.exists(volume)
  const drive: Found = {
    fact: fact("backup.drive", mounted ? "there" : "absent"),
    technical: mounted
      ? `the repository is ${repository}`
      : `${volume} is not mounted`,
  }
  const created = probe.files.exists(posix.join(repository, "config"))
  if (!created && (mounted || plist === undefined))
    return [setup("no-repository", `no restic repository at ${repository}`)]

  if (plist === undefined)
    return [setup("no-schedule", `no ${plistPath}`), drive]
  const gone = plistPaths(plist).filter((path) => !probe.files.exists(path))
  if (gone.length > 0)
    return [
      setup(
        "no-schedule",
        `${plistPath} runs ${gone.join(", ")}, which does not exist`
      ),
      drive,
    ]
  const printed = await probe.exec("launchctl", [
    "print",
    `gui/${uid}/${LABEL}`,
  ])
  if (printed.code !== 0)
    return [setup("no-schedule", `${LABEL} is not loaded`), drive]
  return [setup("ready"), drive, lastBackup(probe, plist)]
}

/** The stamp a run writes only when all of it worked. */
function lastBackup(probe: HostProbe, plist: string): Found {
  const logDir =
    plistEnv(plist, "EIDO_BACKUP_LOG_DIR") ?? `${probe.home}/Library/Logs/eido`
  const stamp = posix.join(logDir, STAMP_FILE)
  const at = Date.parse((probe.files.read(stamp) ?? "").trim())
  if (!Number.isFinite(at))
    return {
      fact: fact("backup.last", "never"),
      technical: `no time in ${stamp}`,
    }
  return {
    fact: fact(
      "backup.last",
      probe.now() - at > MAX_SNAPSHOT_AGE_HOURS * HOUR_MS ? "old" : "fresh",
      day(at)
    ),
    technical: `${stamp} says ${new Date(at).toISOString()}`,
  }
}
