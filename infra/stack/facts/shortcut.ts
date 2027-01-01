// The short address (infra/tailscale/shortcut.ts): a second Tailscale device on the Mac that
// forwards to eido's own address. Asked through its own socket; the Tailscale app is not involved.
import { fact } from "@eido/schemas"

import { parseServeConfig } from "../../tailscale/serve-routes.ts"
import {
  installedCli,
  parseNodeStatus,
  shortcutLayout,
} from "../../tailscale/shortcut.ts"
import type { StackConfig } from "../config.ts"
import { daysLeft, KEY_WARNING_DAYS } from "./phone-access.ts"
import { day, type Found, type HostProbe } from "./probe.ts"

export async function shortcutFact(
  probe: HostProbe,
  config: StackConfig | undefined
): Promise<Found[]> {
  if (probe.platform !== "darwin") return []
  const paths = shortcutLayout(probe.home)
  const found = (
    code: Parameters<typeof fact<"shortcut.address">>[1],
    technical: string,
    detail?: string
  ): Found[] => [{ fact: fact("shortcut.address", code, detail), technical }]
  if (!probe.files.exists(paths.plist)) return found("off", `no ${paths.plist}`)
  const cli = installedCli(probe.files.exists)
  if (cli === undefined)
    return found("stopped", "Homebrew's tailscale is not installed")
  const ask = (...args: string[]) =>
    probe.exec(cli, [`--socket=${paths.socket}`, ...args])
  const [status, serve] = await Promise.all([
    ask("status", "--json"),
    ask("serve", "status", "--json"),
  ])
  const node = parseNodeStatus(status.stdout)
  if (node?.state !== "Running")
    return found(
      "stopped",
      `the second device is ${node?.state ?? "not answering"}; see ${paths.log}`
    )
  const targets = redirects(serve.stdout)
  const origin =
    config === undefined || config.tailnetHost === "localhost"
      ? undefined
      : new URL(config.url).origin
  if (
    origin !== undefined &&
    (targets.length === 0 || targets.some((to) => !to.startsWith(`${origin}$`)))
  )
    return found(
      "wrong-address",
      `it leads to ${targets.join(", ") || "nothing"}, and eido is at ${origin}`
    )
  const days = daysLeft(node.keyExpiry, probe.now())
  return days !== undefined &&
    days <= KEY_WARNING_DAYS &&
    node.keyExpiry !== undefined
    ? found(
        "key-expiring",
        `its key expires ${node.keyExpiry}`,
        day(Date.parse(node.keyExpiry))
      )
    : found("on", `it leads to ${targets.join(", ")}`)
}

/** Where the device sends a browser: `<origin>${REQUEST_URI}` for each name it serves. */
function redirects(text: string): string[] {
  try {
    return Object.values(parseServeConfig(text).Web ?? {}).flatMap((site) => {
      const to = site.Handlers?.["/"]?.Redirect
      return to === undefined ? [] : [to]
    })
  } catch {
    return []
  }
}
