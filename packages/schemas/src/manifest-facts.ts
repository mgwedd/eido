import type { ConnectorManifest } from "./generated/types"

/** As long as the settings schema lets one entry be. */
const MAX = 500

/** A line too long to show whole, in numbered parts, so that no change in it goes unseen. */
function parts(fact: string): string[] {
  if (fact.length <= MAX) return [fact]
  const name = fact.slice(0, 60)
  const size = MAX - name.length - 20
  return Array.from({ length: Math.ceil(fact.length / size) }, (_, index) => {
    const text = fact.slice(index * size, (index + 1) * size)
    return `${name}… (part ${String(index + 1)}) ${text}`
  })
}

/**
 * Everything a connector manifest allows, one short line each, so two manifests can be compared as
 * sets: each operation, its routes and its other terms, the hosts it may reach, how it signs in
 * and with which scopes. The gate lists what a newer manifest adds and removes with it, and the
 * device checks the manifest it is about to sign against that list. The version and the
 * description allow nothing, so they are left out.
 */
export function manifestFacts(manifest: ConnectorManifest): string[] {
  const { operations, auth, egress, ...others } = manifest
  const facts: string[] = []
  const terms = (prefix: string, values: object, skip: readonly string[]) => {
    for (const [key, value] of Object.entries(values))
      if (!skip.includes(key))
        facts.push(`${prefix}${key} ${JSON.stringify(value)}`)
  }
  for (const operation of operations) {
    facts.push(operation.name)
    for (const route of operation.routes ?? [])
      facts.push(
        `${operation.name}: ${route.method} ${route.host}${route.pathPattern}`
      )
    terms(`${operation.name}: `, operation, ["name", "routes"])
  }
  for (const host of egress.hosts)
    for (const prefix of host.pathPrefixes)
      facts.push(
        `network: ${host.methods.join(", ")} ${host.host}${prefix} and below`
      )
  terms("network: ", egress, ["hosts"])
  for (const scope of auth.scopes) facts.push(`sign-in: ${scope}`)
  terms("sign-in: ", auth, ["scopes"])
  terms("", others, ["name", "version", "description"])
  return [...new Set(facts.flatMap(parts))].sort()
}
