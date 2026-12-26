import { trialRequested } from "@eido/schemas"
import { aboutInfo, BUILD_HEADER } from "@/lib/settings"

export const dynamic = "force-dynamic"

/**
 * Same-origin reachability probe used by the shell. Never cached. It names the build that answers,
 * so that a page left open over an update can tell; the page's own code already carries that id.
 * A version on trial (ADR 0025) names none: it may not stay, and no page should load itself from it.
 */
export function GET() {
  const build = trialRequested(process.env)
    ? undefined
    : aboutInfo(undefined, process.env["EIDO_RUNNING_COMMIT"])?.buildId
  return new Response(null, {
    status: 204,
    headers: {
      "Cache-Control": "no-store",
      ...(build == null ? {} : { [BUILD_HEADER]: build }),
    },
  })
}
