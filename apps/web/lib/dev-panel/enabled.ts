/**
 * Whether the dev troubleshooting panel is on: only under `next dev` (the dev stack). Off in
 * every production build.
 */
export function devPanelEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return env["NODE_ENV"] === "development"
}
