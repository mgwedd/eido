// The LaunchAgent that keeps llama-server running (#29). launchd runs the launcher (`bin.ts
// launch`), which verifies the pin and then runs llama-server as its child; if either exits,
// launchd starts the launcher again, so every restart re-verifies the model. When the launcher
// dies, launchd also kills the rest of its process group (AbandonProcessGroup is false), so no
// orphaned llama-server holds the port. Pure functions: tested without launchd.

export const LABEL = "com.eido.llama-server"

/** The agent of the second, smaller model: the same launcher, for the small slot. */
export const SMALL_LABEL = "com.eido.llama-server-small"

export type Label = typeof LABEL | typeof SMALL_LABEL

/** Seconds launchd waits before a restart, so a failing pin does not spin. */
export const THROTTLE_SECONDS = 10

export type Layout = {
  plistPath: string
  logDir: string
  outLog: string
  errLog: string
}

/** launchd needs absolute paths: `~` is not expanded. */
export function layout(home: string, label: Label = LABEL): Layout {
  const name = label.replace("com.eido.", "")
  const logDir = `${home}/Library/Logs/eido`
  return {
    plistPath: `${home}/Library/LaunchAgents/${label}.plist`,
    logDir,
    outLog: `${logDir}/${name}.out.log`,
    errLog: `${logDir}/${name}.err.log`,
  }
}

export function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
}

const str = (value: string) => `<string>${escapeXml(value)}</string>`

export type PlistInput = {
  home: string
  /** Absolute path of the node binary that runs the launcher. */
  node: string
  /** Absolute path of `infra/llama/bin.ts`. */
  launcher: string
  /** Non-secret settings the launcher reads: model dir, binary, port, lock path. */
  env: Record<string, string>
  /** Which agent; the main one unless given. The small one runs `launch --small`. */
  label?: Label
}

export function buildPlist(input: PlistInput): string {
  const { label = LABEL } = input
  const paths = layout(input.home, label)
  const args = [
    input.node,
    "--disable-warning=ExperimentalWarning",
    input.launcher,
    "launch",
    ...(label === SMALL_LABEL ? ["--small"] : []),
  ]
    .map((arg) => `    ${str(arg)}`)
    .join("\n")
  const env = Object.entries(input.env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([key, value]) => `    <key>${escapeXml(key)}</key>\n    ${str(value)}`
    )
    .join("\n")
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${str(label)}
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>${THROTTLE_SECONDS}</integer>
  <key>ProcessType</key>
  <string>Standard</string>
  <key>StandardOutPath</key>
  ${str(paths.outLog)}
  <key>StandardErrorPath</key>
  ${str(paths.errLog)}
</dict>
</plist>
`
}

export const domain = (uid: number): string => `gui/${uid}`
export const target = (uid: number, label: Label = LABEL): string =>
  `${domain(uid)}/${label}`
export const bootstrapArgs = (uid: number, plistPath: string): string[] => [
  "bootstrap",
  domain(uid),
  plistPath,
]
export const bootoutArgs = (uid: number, label: Label = LABEL): string[] => [
  "bootout",
  target(uid, label),
]
export const printArgs = (uid: number, label: Label = LABEL): string[] => [
  "print",
  target(uid, label),
]
/** Kills the running job and starts it again, so the launcher re-reads the active profile. */
export const kickstartArgs = (uid: number, label: Label = LABEL): string[] => [
  "kickstart",
  "-k",
  target(uid, label),
]

export type JobStatus = {
  state: string | undefined
  pid: number | undefined
  runs: number | undefined
  lastExit: string | undefined
}

function field(output: string, name: string): string | undefined {
  return new RegExp(`^\\s*${name} = (.+)$`, "m").exec(output)?.[1]?.trim()
}

/** Reads state, pid, runs and last exit code from `launchctl print gui/<uid>/<label>`. */
export function parsePrint(output: string): JobStatus {
  const pid = field(output, "pid")
  const runs = field(output, "runs")
  return {
    state: field(output, "state"),
    pid: pid === undefined ? undefined : Number(pid),
    runs: runs === undefined ? undefined : Number(runs),
    lastExit: field(output, "last exit code"),
  }
}
