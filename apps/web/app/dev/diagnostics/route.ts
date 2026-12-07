import type { NextRequest } from "next/server"

import { collectDiagnostics } from "@/lib/dev-panel/collect"
import { devPanelEnabled } from "@/lib/dev-panel/enabled"
import { isOwnerRequest } from "@/lib/dev-panel/owner"

export const dynamic = "force-dynamic"

const NO_STORE = { "Cache-Control": "no-store" }

/**
 * The dev troubleshooting panel's data: loopback health, redacted log tails and the
 * names of the settings the web process sees. 404 unless the panel is enabled and the caller is
 * the owner, so it does not exist anywhere else. Read only.
 */
export async function GET(request: NextRequest): Promise<Response> {
  if (!devPanelEnabled() || !(await isOwnerRequest(request)))
    return new Response(null, { status: 404, headers: NO_STORE })
  return Response.json(await collectDiagnostics(), { headers: NO_STORE })
}
