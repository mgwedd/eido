import { aboutInfo, BUILD_HEADER } from "@/lib/settings"

export const dynamic = "force-dynamic"

/**
 * Same-origin reachability probe used by the shell. Never cached. It names the build that answers,
 * so that a page left open over an update can tell; the page's own code already carries that id.
 */
export function GET() {
  const build = aboutInfo(
    undefined,
    process.env["EIDO_RUNNING_COMMIT"]
  )?.buildId
  return new Response(null, {
    status: 204,
    headers: {
      "Cache-Control": "no-store",
      ...(build == null ? {} : { [BUILD_HEADER]: build }),
    },
  })
}
