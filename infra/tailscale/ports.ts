// Which ports `serve-routes` has to be told, when eido's settings no longer say them. The usual port in
// place of a lost one would close the wrong address, and leave the one that is open to the internet.
import { isSettingKey } from "../stack/settings.ts"

const FLAGS = {
  EIDO_EDGE_PORT: "--port",
  EIDO_WEB_PORT: "--web-port",
  EIDO_CORE_PORT: "--core-port",
  EIDO_GATE_PHONE_PORT: "--gate-port",
} as const

/** What to say when a port is not known, or undefined when each is. */
export function portsToName(input: {
  /** What the settings are missing, as `settingsToLook` names it. */
  unknown: readonly string[]
  /** The environment with what is left of the settings. */
  env: Readonly<Record<string, string | undefined>>
  flags: readonly string[]
}): string | undefined {
  const { unknown, env, flags } = input
  // A loss without a setting's name can be any of them.
  const any = unknown.some((name) => !isSettingKey(name))
  const missing = Object.entries(FLAGS).filter(
    ([key, flag]) =>
      (any || unknown.includes(key)) &&
      (env[key] ?? "") === "" &&
      !flags.some((given) => given.split("=", 1)[0] === flag)
  )
  return missing.length === 0
    ? undefined
    : `eido's settings are damaged (${unknown.join(", ")}) and no longer say every port. Nothing was changed. Name them: ${missing.map(([, flag]) => `${flag} N`).join(" ")}, or put the settings right first with pnpm stack:setup.`
}
