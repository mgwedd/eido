"use client"

import * as React from "react"
import type { CoreApiReplyDraftRequest } from "@eido/schemas"
import { goToUnlock } from "@/components/approval-parts"
import {
  approvalText,
  differenceText,
  messageOnScreen,
  readHeld,
  recipients,
  signMessage,
  type Held,
  type Message,
} from "@/lib/replies/approve"
import { refusalText, replySource } from "@/lib/replies/core"
import {
  endOf,
  isOpenEnded,
  phaseFromHistory,
  phaseNow,
  phaseOfIntent,
  WRITE,
  type Kind,
  type Phase,
} from "@/lib/replies/phase"
import type { Answerable, Waiter } from "@/lib/replies/waiter"
import {
  forgetWritten,
  NOTHING_WRITTEN,
  useWritten,
  write,
  type Written,
} from "@/lib/replies/written"
import { loadHistory, rejectIntent } from "@/lib/queue/api"

const NOTHING_SENT = "Nothing was sent."
const ALREADY = "This conversation already had a reply. Yours was not added."
/** When the gate is asked again how an approved reply ended. */
const ASK_AGAIN_MS = [0, 2_000, 4_000, 8_000, 16_000] as const

/** One the gate has, and its kind when that is known. */
interface Intent {
  intentId: string
  kind: Kind
}

export interface Replies {
  phaseOf: (waiter: Answerable) => Phase
  writtenOf: (waiter: Answerable) => Written
  choose: (waiter: Answerable, choice: number) => void
  edit: (waiter: Answerable, text: string) => void
  /** Proposes the text, and signs it when the gate holds just that. */
  send: (
    waiter: Answerable,
    to: string,
    text: string,
    from: string | null
  ) => void
  /** Keeps the text as a draft in the mailbox; without one, eido writes it. */
  save: (waiter: Waiter, text?: string) => void
  /** Signs the reply the gate holds, as it is on screen. */
  approve: (waiter: Answerable, intentId: string, held: Held) => void
  /** Reads what the gate holds. */
  read: (waiter: Answerable, intent: Intent) => void
  discard: (waiter: Answerable, intent: Intent) => void
  /** Back to writing after a reply that did not go out. */
  again: (waiter: Answerable, intentId: string) => void
}

/** One that went out, or is in the mailbox as a draft: the words are no longer only here. */
const isDelivered = (phase: Phase): boolean =>
  phase.step === "done" && (phase.end === "sent" || phase.end === "saved")

/**
 * The replies of a list, each from the text in the box to what the gate says became of it. It is
 * held here and not in the open row, so closing a row loses nothing and stops nothing. `onChanged`
 * runs after what the gate holds may have changed.
 */
export function useReplies(
  waiters: readonly Answerable[],
  onChanged: () => void
): Replies {
  const [steps, setSteps] = React.useState<
    ReadonlyMap<string, { phase: Phase; seen: Answerable }>
  >(new Map())
  const written = useWritten()
  // Outside the render, so a second press in the same tick finds the first one running.
  const busy = React.useRef(new Set<string>())
  const latest = React.useRef(waiters)
  React.useEffect(() => {
    latest.current = waiters
  })

  const setPhase = (waiter: Answerable, phase: Phase) => {
    if (isDelivered(phase)) forgetWritten(waiter.id)
    const seen = latest.current.find(({ id }) => id === waiter.id) ?? waiter
    setSteps((current) => new Map(current).set(waiter.id, { phase, seen }))
  }
  const phaseOf = (waiter: Answerable): Phase => {
    const step = steps.get(waiter.id)
    return phaseNow(
      step && { phase: step.phase, reread: step.seen !== waiter },
      waiter.live
    )
  }
  const writtenOf = ({ id }: Answerable) => written.get(id) ?? NOTHING_WRITTEN
  // Sent from another card or another device.
  const delivered = waiters
    .filter((waiter) => written.has(waiter.id) && isDelivered(phaseOf(waiter)))
    .map(({ id }) => id)
    .join(" ")
  React.useEffect(() => {
    if (delivered !== "") delivered.split(" ").forEach(forgetWritten)
  }, [delivered])

  const once = (waiter: Answerable, action: () => Promise<void>) => {
    if (busy.current.has(waiter.id)) return
    busy.current.add(waiter.id)
    void action().finally(() => busy.current.delete(waiter.id))
  }
  /** One that asks the gate for something, so what waits or was done can be another after it. */
  const change = (waiter: Answerable, action: () => Promise<void>) =>
    once(waiter, () => action().finally(onChanged))

  /** The gate no longer waits for this one; its history says what became of it. */
  const decided = (waiter: Answerable, { intentId, kind }: Intent) =>
    setPhase(waiter, {
      step: "done",
      intentId,
      kind,
      end: "unconfirmed",
      to: null,
    })

  const readInto = async (
    waiter: Answerable,
    { intentId, kind }: Intent,
    note: string | null
  ) => {
    const load = await readHeld(intentId)
    if (load.ok) {
      const { held } = load
      return setPhase(waiter, {
        step: "held",
        intentId,
        kind: held.message.kind,
        held,
        note,
      })
    }
    if (load.code === "unauthenticated") return goToUnlock()
    if (load.code === "already_decided")
      return decided(waiter, { intentId, kind })
    setPhase(waiter, {
      step: "unread",
      intentId,
      kind,
      note: approvalText(load.code, NOTHING_SENT),
    })
  }

  /** Signs what `shown` says and nothing else. */
  const sign = async (
    waiter: Answerable,
    intentId: string,
    shown: Message,
    /** What is on screen, when that is the gate's own text. */
    seen: Held | null
  ) => {
    const { kind } = shown
    setPhase(waiter, {
      step: "working",
      label:
        seen?.strength === "tap" ? "Checking…" : "Waiting for your passkey…",
      held: seen,
    })
    const outcome = await signMessage(intentId, shown)
    if (outcome.status === "approved")
      return setPhase(waiter, {
        step: "done",
        intentId,
        kind,
        end: endOf(kind, outcome.execution),
        to: recipients(shown),
      })
    if (outcome.status === "different")
      return setPhase(waiter, {
        step: "held",
        intentId,
        kind: outcome.held.message.kind,
        held: outcome.held,
        note: differenceText(outcome.difference, outcome.held.message),
      })
    const { code, held } = outcome
    if (code === "unauthenticated") return goToUnlock()
    if (code === "already_decided") return decided(waiter, { intentId, kind })
    const note = approvalText(code, NOTHING_SENT)
    setPhase(
      waiter,
      // With an answer lost on its way, what is on screen may no longer be waiting.
      held === null || code === "network" || code === "invalid_response"
        ? { step: "unread", intentId, kind, note }
        : { step: "held", intentId, kind, held, note }
    )
  }

  /** Proposes, and gives the intent to go on with when one now waits. */
  const propose = async (
    waiter: Answerable,
    request: CoreApiReplyDraftRequest,
    undone: "sent" | "saved"
  ): Promise<Intent | null> => {
    const answer = await replySource.propose(request)
    if (!answer.ok) {
      if (answer.reason === "unauthenticated") goToUnlock()
      else if (answer.live === undefined)
        setPhase(waiter, {
          step: "write",
          note: refusalText(answer.reason, undone),
        })
      else {
        // One reply per conversation: the one it has is opened, and nothing is added.
        const phase = phaseOfIntent(answer.live)
        if (phase.step === "held") await readInto(waiter, answer.live, ALREADY)
        else setPhase(waiter, phase)
      }
      return null
    }
    const { intentId, kind, state } = answer.value
    const phase = phaseOfIntent({ intentId, kind, state })
    if (phase.step === "held") return { intentId, kind }
    setPhase(
      waiter,
      phase.step === "write"
        ? {
            step: "write",
            note: refusalText("gate_refused", undone),
            over: intentId,
          }
        : phase
    )
    return null
  }

  const waitingFor = waiters.flatMap((waiter) => {
    const phase = phaseOf(waiter)
    return phase.step === "done" && isOpenEnded(phase.end)
      ? [{ waiter, phase }]
      : []
  })
  const askHistory = React.useEffectEvent(async () => {
    await Promise.all(
      waitingFor.map(async ({ waiter, phase }) => {
        const history = await loadHistory(phase.intentId)
        if (!history.ok) return
        const next = phaseFromHistory(phase, history.value)
        if (next.step === "done" && next.end === phase.end) return
        setPhase(waiter, next)
        onChanged()
      })
    )
  })
  const open = waitingFor.map(({ phase }) => phase.intentId).join(" ")
  React.useEffect(() => {
    if (open === "") return
    let timer: number
    const ask = (turn: number) => {
      const wait = ASK_AGAIN_MS[turn]
      if (wait === undefined) return
      timer = window.setTimeout(() => {
        void askHistory().then(() => {
          if (!ended) ask(turn + 1)
        })
      }, wait)
    }
    let ended = false
    ask(0)
    return () => {
      ended = true
      window.clearTimeout(timer)
    }
  }, [open])

  return {
    phaseOf,
    writtenOf,
    choose: (waiter, choice) => write(waiter.id, (now) => ({ ...now, choice })),
    edit: (waiter, text) =>
      write(waiter.id, (now) => ({
        ...now,
        edits: { ...now.edits, [now.choice]: text },
      })),
    send: (waiter, to, text, from) =>
      change(waiter, async () => {
        setPhase(waiter, {
          step: "working",
          label: "Checking…",
          held: null,
        })
        const intent = await propose(
          waiter,
          waiter.obligationId === null
            ? { chat: waiter.text.chat, body: text }
            : { obligationId: waiter.obligationId, body: text, send: true },
          "sent"
        )
        if (intent !== null)
          await sign(
            waiter,
            intent.intentId,
            messageOnScreen(waiter.channel, to, text, from),
            null
          )
      }),
    save: (waiter, text) =>
      change(waiter, async () => {
        setPhase(waiter, {
          step: "working",
          label: "Saving the draft…",
          held: null,
        })
        const { obligationId } = waiter
        const intent = await propose(
          waiter,
          text === undefined
            ? { obligationId }
            : { obligationId, body: text, send: false },
          "saved"
        )
        // The gate wants the owner to see this one first.
        if (intent !== null) await readInto(waiter, intent, null)
      }),
    approve: (waiter, intentId, held) =>
      change(waiter, () => sign(waiter, intentId, held.message, held)),
    read: (waiter, intent) =>
      once(waiter, () => readInto(waiter, intent, null)),
    discard: (waiter, intent) =>
      change(waiter, async () => {
        const { intentId, kind } = intent
        const before = phaseOf(waiter)
        setPhase(waiter, {
          step: "working",
          label: "Discarding…",
          held: before.step === "held" ? before.held : null,
        })
        const result = await rejectIntent(intentId)
        if (result.ok) {
          forgetWritten(waiter.id)
          return setPhase(waiter, { ...WRITE, over: intentId })
        }
        if (result.error.code === "unauthenticated") return goToUnlock()
        if (result.error.code === "already_decided")
          return decided(waiter, intent)
        const note = "It was not discarded. Try again."
        setPhase(
          waiter,
          before.step === "held"
            ? { ...before, note }
            : { step: "unread", intentId, kind, note }
        )
      }),
    again: (waiter, intentId) => setPhase(waiter, { ...WRITE, over: intentId }),
  }
}
