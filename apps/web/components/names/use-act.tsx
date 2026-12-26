"use client"

import * as React from "react"

import { SaveNotice, type BarNotice } from "@/components/access/access-bar"

/** What the last step came to, and the part of the card it is said in. */
export type Said = { at: string; notice: BarNotice }

/** One step at a time, and what it came to, which takes the focus. */
export function useAct() {
  const [busy, setBusy] = React.useState<string | null>(null)
  const [said, setSaid] = React.useState<Said | null>(null)

  async function act(id: string, step: () => Promise<Said>): Promise<void> {
    setSaid(null)
    setBusy(id)
    const result = await step()
    setSaid(result)
    setBusy(null)
  }

  return {
    /** What runs now, by the id it was started with. */
    busy,
    act,
    /** Says what came of a step after it ended. */
    say: setSaid,
    clear: () => setSaid(null),
    /** The line for one part of the card; nothing while there is nothing to say there. */
    saidAt: (at: string) =>
      said?.at === at ? <SaveNotice notice={said.notice} /> : null,
  }
}
