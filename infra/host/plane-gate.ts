// The gate's command line tools (assistant-link, connect, enrol-code, passkeys) in split plane mode (#795). The
// gate's control socket and its keychain belong to the hidden user `_eidogate`, so the owner's own
// account cannot reach either. The tools therefore run as that user: `sudo` asks the owner for
// their password and starts node under `_eidogate` against the plane's gate directory and control
// socket. The owner's account never reads the vault: `connect` writes a credential through the
// keychain the gate daemon already unlocked, as the gate user.
import { NAMES, SERVICE_PATH, type PlaneLayout } from "./plane.ts"
import { shellQuote } from "./shell.ts"

export type PlaneGateInput = {
  layout: PlaneLayout
  /** The node that runs the tool: the service users must be able to read it. */
  node: string
  /** The gate script's node arguments, from `packages/gate/package.json` in the plane's app copy. */
  scriptArgs: readonly string[]
  /** `connect` also needs the keychain; the others reach the gate through its control socket alone. */
  script: "assistant-link" | "connect" | "enrol-code" | "passkeys"
  /** The tool's own arguments, passed through. */
  args: readonly string[]
}

export type PlaneGateCommand = {
  command: string
  args: string[]
  /** The same command as a line the owner can paste into a terminal. */
  line: string
}

/** Changes to the gate package directory, then replaces the shell with `env -i` so only the listed variables reach node. */
const RUN_IN_DIR = 'cd "$1" && shift && exec /usr/bin/env -i "$@"'

/**
 * `sudo -u _eidogate -- /bin/sh -c ... sh <gate package dir> NAME=VALUE... node <script args> <args>`.
 * The environment is cleared and rebuilt, the way the gate daemon's is, so nothing of the owner's
 * (their `HOME`, `PATH`, tokens in the shell) reaches a process that runs as another user.
 */
export function planeGateCommand(input: PlaneGateInput): PlaneGateCommand {
  const { layout } = input
  if (input.node.startsWith("/Users/"))
    throw new Error(
      `node is at ${input.node}, inside a home the gate user cannot read; run this with the node the plane was installed with, outside /Users`
    )
  const env = {
    EIDO_GATE_DATA_DIR: layout.gateDir,
    EIDO_GATE_CONTROL_SOCKET: layout.controlSocket,
    ...(input.script === "connect"
      ? { EIDO_GATE_KEYCHAIN_PATH: layout.keychain }
      : {}),
    HOME: layout.gateHome,
    PATH: SERVICE_PATH,
  }
  const args = [
    "-u",
    NAMES.gate,
    "--",
    "/bin/sh",
    "-c",
    RUN_IN_DIR,
    "sh",
    `${layout.app}/packages/gate`,
    ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
    input.node,
    ...input.scriptArgs,
    ...input.args,
  ]
  return {
    command: "/usr/bin/sudo",
    args,
    line: ["/usr/bin/sudo", ...args].map(shellQuote).join(" "),
  }
}
