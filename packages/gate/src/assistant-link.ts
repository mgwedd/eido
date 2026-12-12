import { createAssistantLinkClient } from "./internal/client"
import { CONTROL_SOCKET_ENV } from "./enrol-code"

// `pnpm stack:gate assistant-link`: run on the Mac, as the gate user, to link the gate to the
// remote assistant relay (#1186, ADR 0018). The running gate makes a new agent token, keeps it in
// its vault and answers with the token's SHA-256, which this prints for the relay's installer.
// The token itself is never shown. Running it again replaces the token, so the relay must be
// given the new hash.

type Output = { out: (line: string) => void; err: (line: string) => void }

export async function assistantLink(
  env: Readonly<Record<string, string | undefined>>,
  output: Output
): Promise<number> {
  const socketPath = env[CONTROL_SOCKET_ENV]
  if (socketPath === undefined || socketPath === "") {
    output.err(`${CONTROL_SOCKET_ENV} is not set`)
    return 2
  }
  try {
    const linked = await createAssistantLinkClient({ socketPath }).link()
    output.out(linked.tokenSha256)
    output.err(
      "Give this hash to the eido relay installer (--agent-token-hash). Any earlier link stops working."
    )
    return 0
  } catch (error) {
    output.err(
      `Could not link the assistant relay: ${error instanceof Error ? error.message : String(error)}`
    )
    return 1
  }
}

if (import.meta.main) {
  process.exitCode = await assistantLink(process.env, {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  })
}
