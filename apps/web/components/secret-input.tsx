import type * as React from "react"

/**
 * What every secret typed into eido has, except the recovery key. The recovery key can be a login
 * the browser saved for this address, so a field that takes another secret says it is a new
 * password (a browser fills no saved login into one) and asks managers to leave it alone.
 */
export const SECRET_INPUT = {
  type: "password",
  autoComplete: "new-password",
  autoCorrect: "off",
  autoCapitalize: "off",
  spellCheck: false,
  "data-1p-ignore": true,
  "data-bwignore": true,
  "data-lpignore": "true",
} as const satisfies React.ComponentProps<"input"> & Record<string, unknown>

/**
 * The name a browser saves the form's secret under. Without one, a browser that offers to save an
 * API key can offer to replace the only other login of this address: the recovery key. No secret
 * field here has a `name`, so a form sent without its handler puts nothing in the address.
 */
export function SavedAs({ name }: { name: string }) {
  return (
    <input
      type="text"
      autoComplete="username"
      value={name}
      readOnly
      aria-hidden
      className="hidden"
    />
  )
}
