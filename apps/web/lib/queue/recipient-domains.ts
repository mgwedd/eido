// How the gate counts each domain an email from Claude goes to. It is part of what the owner
// signs, and their answer becomes a rule: a domain they have not seen here waits (ADR 0019).

/** The owner chooses between the first two. A `provider` is a mail provider, always personal. */
export type DomainKind = "business" | "personal" | "provider"
export type RecipientDomain = { domain: string; kind: DomainKind }

const KINDS: readonly string[] = [
  "business",
  "personal",
  "provider",
] satisfies DomainKind[]

export const DOMAIN_LABELS: Readonly<Record<DomainKind, string>> = {
  business: "Business",
  personal: "Personal",
  provider: "Personal",
}

const isEntry = (value: unknown): value is RecipientDomain =>
  typeof value === "object" &&
  value !== null &&
  "domain" in value &&
  typeof value.domain === "string" &&
  "kind" in value &&
  typeof value.kind === "string" &&
  KINDS.includes(value.kind)

/** The domains a payload carries: none when it has none or they cannot be read. */
export const recipientDomains = (value: unknown): readonly RecipientDomain[] =>
  Array.isArray(value) && value.every(isEntry) ? value : []

/** The domain of an address, written as the gate writes it. */
export const domainOf = (address: string): string =>
  address.slice(address.lastIndexOf("@") + 1).toLowerCase()

/** The entries for domains the email still goes to: the gate refuses one that it does not. */
export function stillUsed(
  entries: readonly RecipientDomain[],
  args: Readonly<Record<string, unknown>>
): RecipientDomain[] {
  const used = new Set(
    [args["to"], args["cc"], args["bcc"]]
      .flat()
      .flatMap((address) =>
        typeof address === "string" ? [domainOf(address)] : []
      )
  )
  return entries.filter(({ domain }) => used.has(domain))
}
