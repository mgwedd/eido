import { InfoTip } from "@/components/info-tip"

const PROMISES = [
  {
    promise: "Eido always hides the passwords and codes it finds.",
    tip: "About passwords and codes",
    note: "Whatever the rules say. Finding them in text isn’t perfect, so keep your passwords in a password manager.",
  },
  {
    promise: "Opening takes your passkey.",
    tip: "About opening access",
    note: "Closing access never does.",
  },
  {
    promise: "An agent can’t loosen its own rules.",
    tip: "About agents and rules",
    note: "And a guess about a topic never lets one skip asking you.",
  },
] as const

/** What holds whatever the rules say. */
export function AccessPromises() {
  return (
    <section
      aria-label="Three promises no setting can change"
      className="flex flex-col gap-1 border-t px-4 py-4 @2xl/access:px-6"
    >
      <h2 className="text-xs text-muted-foreground">
        Always, whatever you set
      </h2>
      <ol className="grid gap-x-8 gap-y-1 @2xl/access:grid-cols-3">
        {PROMISES.map(({ promise, tip, note }) => (
          <li
            key={promise}
            className="flex min-h-11 items-center justify-between gap-1 text-sm font-medium"
          >
            {promise}
            <InfoTip label={tip}>{note}</InfoTip>
          </li>
        ))}
      </ol>
    </section>
  )
}
