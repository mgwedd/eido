import { originalBlobPath } from "@/lib/documents"

export const dynamic = "force-dynamic"

const SHA256 = /^[0-9a-f]{64}$/

/**
 * Sends the browser on to a document's original in core. A link cannot renew the role assertion that
 * core checks (ADR 0010) and carry on, but every page request does (proxy.ts), so with Auth0 the
 * link comes by here first and works however it is opened.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ sha256: string }> }
): Promise<Response> {
  const { sha256 } = await params
  const known = SHA256.test(sha256)
  return new Response(null, {
    status: known ? 307 : 404,
    headers: {
      "Cache-Control": "no-store",
      ...(known ? { Location: originalBlobPath(sha256) } : {}),
    },
  })
}
