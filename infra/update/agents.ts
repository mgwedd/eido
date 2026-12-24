// The other LaunchAgents that run this repo's code: the model's server and the nightly backup.
// After an update their plists name `current` instead of a checkout, so later updates reach them
// too. Pure text: the plist keeps everything else the owner's install wrote into it.
import { escapeXml } from "../llama/launchd.ts"

export type AgentEntry = "infra/llama/bin.ts" | "infra/backup/bin.ts"

/** `plist` with every path into the repo it names moved to `root`; undefined when it needs no change. */
export function repoint(
  plist: string,
  entry: AgentEntry,
  root: string
): string | undefined {
  const before = new RegExp(
    `<string>([^<]*)/${entry.replaceAll(".", "\\.")}</string>`
  ).exec(plist)?.[1]
  const after = escapeXml(root)
  if (before === undefined || before === after) return undefined
  return plist.replaceAll(
    `<string>${before}/infra/`,
    `<string>${after}/infra/`
  )
}

/** The llama.cpp release a model.lock pins. */
export const pinnedBuild = (lock: string | undefined): string | undefined =>
  /^llama_cpp_build:\s*(b\d+)\s*$/m.exec(lock ?? "")?.[1]

/** `plist` with the pinned llama-server of `from` replaced by the one of `to`, where it names it. */
export const withBuild = (plist: string, from: string, to: string): string =>
  plist.replaceAll(`/llama.cpp/${from}/`, `/llama.cpp/${to}/`)
