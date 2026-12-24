import { InfoTip } from "@/components/info-tip"

const PROMISES = [
  {
    promise: "Eido always hides the passwords and codes it finds.",
    note: "Finding them in text isn’t perfect, so keep your passwords in a password manager.",
  },
  { promise: "Opening takes your passkey." },
  { promise: "An agent can’t loosen its own rules." },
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
        {PROMISES.map((one) => (
          <li
            key={one.promise}
            className="flex min-h-11 items-center gap-1 text-sm font-medium"
          >
            {one.promise}
            {"note" in one ? (
              <InfoTip label="About passwords and codes">{one.note}</InfoTip>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  )
}
