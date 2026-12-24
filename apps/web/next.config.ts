import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import type { NextConfig } from "next"
import { oldAddressRedirects } from "./lib/old-addresses"
import { securityHeaders } from "./lib/security-headers"

// Local-first: no Next.js telemetry. Set here (not in package.json scripts) so it works on every shell.
process.env["NEXT_TELEMETRY_DISABLED"] = "1"

// `next dev` serves HMR and dev assets only to localhost and the host it binds (127.0.0.1) unless
// the origin is listed. The stack (`pnpm stack:dev`, #374) sets EIDO_TAILNET_HOST so the app also
// reloads when opened at https://<host>.ts.net:8443. Only the hostname is matched, not the port.
const tailnetHost = process.env["EIDO_TAILNET_HOST"]

// About in "Is eido healthy": the package version and the build id (the git commit). Without git no
// id is baked in and the card omits the row. The stack's web names the commit it was started from
// instead (EIDO_RUNNING_COMMIT, lib/settings.ts): a build from turbo's cache bakes in an older one.
function buildId(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    return ""
  }
}
const { version } = JSON.parse(readFileSync("./package.json", "utf8")) as {
  version: string
}

const nextConfig: NextConfig = {
  // The prod stack serves a copy of the build, so building again never empties what it serves
  // (infra/stack/web-build.ts). Builds and `next dev` leave this unset and write `.next`.
  distDir: process.env["EIDO_WEB_DIST_DIR"] || ".next",
  env: {
    NEXT_PUBLIC_APP_VERSION: version,
    NEXT_PUBLIC_BUILD_ID: buildId(),
    NEXT_PUBLIC_AUTH0_ENABLED: process.env["AUTH0_DOMAIN"] ? "true" : "false",
  },
  // `next dev` rewrites apps/web/AGENTS.md on every run unless this is off (#377).
  agentRules: false,
  // `forbidden()` answers refused pages with a real 403 (app/forbidden.tsx, #370).
  // `agentUpgrade: "security"` lets Next.js nudge agents about security releases only.
  experimental: { authInterrupts: true, agentUpgrade: "security" },
  transpilePackages: ["@eido/ui"],
  allowedDevOrigins: tailnetHost ? [tailnetHost] : [],
  // Every page the chat replaced. They run before the proxy, so signing in returns to the card.
  redirects: () => Promise.resolve(oldAddressRedirects()),
  headers() {
    return Promise.resolve([
      { source: "/:path*", headers: securityHeaders() },
      // The chat page is rendered per request but holds nothing of the owner's, so the service
      // worker may keep it to open eido offline. Next's own header would forbid that.
      {
        source: "/",
        headers: [
          { key: "Cache-Control", value: "private, no-cache, must-revalidate" },
        ],
      },
      {
        source: "/:file(sw\\.js|sw-routing\\.js)",
        headers: [
          {
            key: "Cache-Control",
            value: "no-cache, no-store, must-revalidate",
          },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ])
  },
}

export default nextConfig
