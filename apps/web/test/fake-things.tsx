import * as React from "react"
import { useKeydown } from "@/hooks/use-keydown"
import {
  useOpenThing,
  useThingTitle,
  useUnsavedWork,
  type ThingProps,
} from "@/components/things/context"
import { isShortcutEvent } from "@/lib/shortcuts"
import { THINGS, thingHref, type ThingKind } from "@/lib/things"

// Stand-ins for the cards, for tests of the chat around them: each says what it was given, and
// loads nothing. `vi.mock("../components/things", () => import("./fake-things"))`.

/** The presses each kind's card heard, in order. */
export const heard: string[] = []

function fake(kind: ThingKind): React.ComponentType<ThingProps> {
  return function FakeThing({ params, size }) {
    const open = useOpenThing()
    const [title, setTitle] = React.useState<string | null>(null)
    const [broken, setBroken] = React.useState(false)
    const [edited, setEdited] = React.useState(false)
    useUnsavedWork(edited)
    useThingTitle(title)
    useKeydown((event) => {
      if (isShortcutEvent(event)) heard.push(`${kind} ${event.key}`)
    })
    if (broken) throw new Error(`${kind} broke`)
    return (
      <div data-testid={kind} data-size={size}>
        <p>{`${kind} ${JSON.stringify(params)}`}</p>
        <input aria-label={`${kind} field`} />
        <button onClick={() => setTitle("3 of them")}>{kind} title</button>
        <button onClick={() => setBroken(true)}>{kind} break</button>
        <button onClick={() => setEdited(!edited)}>
          {kind} {edited ? "save" : "edit"}
        </button>
        <button onClick={() => open(kind, params, { full: true })}>
          {kind} all
        </button>
        <button onClick={() => open("document", { id: "abc" })}>
          {kind} document
        </button>
        <button onClick={() => open(kind, { entity: "9" }, { full: true })}>
          {kind} one
        </button>
        <a href={thingHref("replies", { entity: "7" })}>{kind} replies</a>
        <a href="/queue?intent=int_9">{kind} old link</a>
        <a href="https://example.invalid/away">{kind} away</a>
      </div>
    )
  }
}

export const THING_CODE = Object.fromEntries(
  THINGS.map(({ kind }) => {
    const code = { default: fake(kind) }
    return [kind, () => Promise.resolve(code)]
  })
)
