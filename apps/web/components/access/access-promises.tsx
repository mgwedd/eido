const PROMISES = [
  {
    promise: "Passwords and sign-in codes stay on your Mac.",
    note: "Finding them in text isn’t perfect, so keep your passwords in a password manager.",
  },
  {
    promise: "Opening access takes your passkey.",
    note: "Closing it never does.",
  },
  {
    promise: "An agent can’t loosen its own rules.",
    note: "A guess about a topic never lets one skip asking you.",
  },
] as const

/** What holds whatever the rules say. */
export function AccessPromises() {
  return (
    <section
      aria-label="Three promises no setting can change"
      className="flex flex-col gap-3 border-t px-4 py-5 @2xl/access:px-6"
    >
      <h2 className="text-base font-semibold">
        Three promises no setting can change
      </h2>
      <ol className="grid gap-x-8 gap-y-3.5 @2xl/access:grid-cols-3">
        {PROMISES.map(({ promise, note }) => (
          <li key={promise} className="text-sm">
            <p className="font-medium">{promise}</p>
            <p className="text-muted-foreground">{note}</p>
          </li>
        ))}
      </ol>
    </section>
  )
}
