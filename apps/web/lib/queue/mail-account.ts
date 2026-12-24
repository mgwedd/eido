// The value of a From choice: one text for the connector and the address, so picking an account
// can only ever change both together. The gate refuses to send from an address that is not the
// connector's own.

const SEPARATOR = ":"

/** "gmail:owner@example.com", with the domain in lower case as the gate writes it. */
export function mailAccountValue(
  connector: unknown,
  address: unknown
): string | undefined {
  if (typeof connector !== "string" || typeof address !== "string")
    return undefined
  const at = address.lastIndexOf("@") + 1
  return `${connector}${SEPARATOR}${address.slice(0, at)}${address.slice(at).toLowerCase()}`
}

/** The connector and address behind a From choice's value. */
export function parseMailAccount(value: string): {
  connector: string
  from: string
} {
  const at = value.indexOf(SEPARATOR)
  return { connector: value.slice(0, at), from: value.slice(at + 1) }
}
