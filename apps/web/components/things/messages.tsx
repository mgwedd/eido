"use client"

import { MessagesPickerView } from "@/components/messages-picker-view"
import { MessagesSetup, useMessagesSetup } from "@/components/messages-setup"
import { useOpenThing, type ThingProps } from "@/components/things/context"
import {
  nextAction,
  type BroughtStep,
  type SetupStepId,
} from "@/lib/messages-setup"
import type { ThingParams } from "@/lib/things"

/** The step a link asks for. It only comes first; nothing runs before the owner presses. */
function broughtBy(params: ThingParams): BroughtStep | undefined {
  if (params["check"] === "sending") return "sending"
  return params["ask"] === "contacts" ? "names" : undefined
}

/** The steps the picker does not settle itself, so they stand above it. */
const ABOVE_PICKER: ReadonlySet<SetupStepId> = new Set([
  "reader",
  "disk",
  "on",
  "sending",
])

/** What texts still need, or that they work. At full size, whom eido reads. */
export default function MessagesCard({ params, size }: ThingProps) {
  const open = useOpenThing()
  const setup = useMessagesSetup()
  const brought = broughtBy(params)
  const steps = (
    <MessagesSetup
      {...setup}
      brought={brought}
      size={size}
      onChoose={() => open("messages", params, { full: true })}
      onSetUp={() => open("setup", { feature: "messages" })}
    />
  )
  if (size === "card") return steps
  const known = setup.state.status === "ready" ? setup.state.setup : undefined
  const step =
    known === undefined ? undefined : nextAction(known, false, brought)?.step
  // An older reader still lists the conversations; any other trouble with it leaves nothing to show.
  const readable =
    known === undefined ||
    known.reader === "ready" ||
    known.reader === "outdated"
  return (
    <>
      {step !== undefined && ABOVE_PICKER.has(step) ? steps : null}
      {readable ? <MessagesPickerView saved={params["saved"] === "1"} /> : null}
    </>
  )
}
