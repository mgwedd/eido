/**
 * Whether the dev troubleshooting panel is on: only under `next dev` (the dev stack), and only
 * when the owner set `EIDO_DEV_PANEL=1` for the web process. Off in production and by default.
 */
export function devPanelEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return env["NODE_ENV"] === "development" && env["EIDO_DEV_PANEL"] === "1"
}
