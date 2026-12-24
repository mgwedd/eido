import type { PassManager } from "./generated/types"

/**
 * The password managers the gate can read a model vendor's key from (ADR 0021): the maker's own
 * command, the settings that pin it, and the hosts it calls. The gate reads these to run the
 * command and `infra/host/egress.ts` reads them to open the same hosts on the gate user's pf
 * allowlist, so the two cannot disagree.
 */
export const PASS_MANAGERS: Readonly<
  Record<PassManager, { command: string; pathEnv: string; sha256Env: string }>
> = {
  proton_pass: {
    command: "pass-cli",
    pathEnv: "EIDO_PASS_CLI_PATH",
    sha256Env: "EIDO_PASS_CLI_SHA256",
  },
  onepassword: {
    command: "op",
    pathEnv: "EIDO_OP_CLI_PATH",
    sha256Env: "EIDO_OP_CLI_SHA256",
  },
  bitwarden: {
    command: "bws",
    pathEnv: "EIDO_BWS_CLI_PATH",
    sha256Env: "EIDO_BWS_CLI_SHA256",
  },
}

/** Every manager, in the order the settings page lists them. */
export const PASS_MANAGER_NAMES: readonly PassManager[] = [
  "onepassword",
  "bitwarden",
  "proton_pass",
]

/** The sign-in address of the owner's 1Password account. Only the pf allowlist needs it: the token names it to `op`. */
export const OP_ACCOUNT_HOST_ENV = "EIDO_OP_ACCOUNT_HOST"
/** The owner's Bitwarden server, when it is not Bitwarden's own in the US. */
export const BWS_SERVER_URL_ENV = "EIDO_BWS_SERVER_URL"

type Env = Readonly<Record<string, string | undefined>>

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
const ONEPASSWORD_HOST = new RegExp(
  `^(?:${LABEL}\\.)+1password\\.(?:com|ca|eu)$`
)

/** The one 1Password host the gate may reach: `my.1password.com` unless the owner names theirs. */
export function parseOnePasswordHost(env: Env): string {
  const host = env[OP_ACCOUNT_HOST_ENV] ?? ""
  if (host === "") return "my.1password.com"
  if (!ONEPASSWORD_HOST.test(host))
    throw new Error(
      `${OP_ACCOUNT_HOST_ENV} must be an account's sign-in address under 1password.com, 1password.ca or 1password.eu, not ${JSON.stringify(host)}`
    )
  return host
}

export type BitwardenServer = {
  /** Given to `bws` as its server; undefined for its own default. */
  url?: string
  hosts: readonly string[]
}

/** The Bitwarden server `bws` signs in to. The access token is sent there, so it must be https. */
export function parseBitwardenServer(env: Env): BitwardenServer {
  const value = env[BWS_SERVER_URL_ENV] ?? ""
  if (value === "")
    return { hosts: ["api.bitwarden.com", "identity.bitwarden.com"] }
  // pf opens 443 only, so a port is refused here and not left to time out. The last label starts
  // with a letter, which no spelling of an IP address does, and names no loopback. A server on the
  // owner's own network is theirs to name.
  if (
    !new RegExp(
      `^https://(?:${LABEL}\\.)+(?!localhost/?$)[a-z][a-z0-9-]*/?$`
    ).test(value)
  )
    throw new Error(
      `${BWS_SERVER_URL_ENV} must be https:// and a host name, with no port or path, not ${JSON.stringify(value)}`
    )
  const { origin, hostname } = new URL(value)
  return { url: origin, hosts: [hostname] }
}
