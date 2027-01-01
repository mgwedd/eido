"use client"

import * as React from "react"
import { flushSync } from "react-dom"
import type {
  CoreApiCatchUp,
  CoreApiCatchUpUpdate,
  GateMailSortStatus,
} from "@eido/schemas"
import { goToUnlock } from "@/components/approval-parts"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useWorkChanged } from "@/hooks/use-work-changed"
import { CLOSED_TEXT } from "@/lib/access/stop"
import { loadCredentialStatus } from "@/lib/auth/unlock"
import {
  loadCatchUp,
  loadSort,
  loadSortIds,
  readInbox,
  requestClear,
  saveUpdate,
  signSort,
  stopSort,
  undoSort,
  type Failure,
  type Signed,
} from "@/lib/inbox/api"
import {
  coversExactly,
  namesSenders,
  sameApprovals,
  waitingApproval,
  type SortApproval,
} from "@/lib/inbox/approval"
import { applyUpdate, differences, included } from "@/lib/inbox/catch-up"
import {
  emails,
  RULES_HINT,
  RULES_LINK,
  type NoticeLink,
} from "@/lib/inbox/words"
import { enrolUrl } from "@/lib/enrol"
import { rejectIntent } from "@/lib/queue/api"
import { thingHref } from "@/lib/things"

/** How often a batch that runs, or a mailbox that is being read, is asked how far it is. */
const POLL_MS = 1_500
/** The same while the mailbox or eido cannot be reached. */
const WAIT_MS = 5_000

/** One approval covers at most this many messages of one account. */
const APPROVAL_MAX = 20_000

/** Said above the button: what kept something from happening, and that nothing happened. */
export type Notice = {
  text: string
  lines?: readonly string[]
  /** Not an error: the owner closed the passkey prompt. */
  quiet?: boolean
  /** Where the owner can do something about it. */
  link?: NoticeLink
  /** It says that these still wait, and is gone once one of them does not. */
  waits?: readonly string[]
}

type Load =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; data: CoreApiCatchUp }

type Phase =
  | { step: "idle" }
  | { step: "preparing" }
  | {
      step: "approval"
      approvals: SortApproval[]
      /** What the gate read from their lists. Without it there is no Approve and no prompt. */
      lists?: GateMailSortStatus[]
      signing: boolean
    }

const RUNNING: ReadonlySet<GateMailSortStatus["state"]> = new Set([
  "running",
  "paused",
  "undoing",
])
const SETTLED: ReadonlySet<GateMailSortStatus["state"]> = new Set([
  "done",
  "undone",
  "failed",
])

const OFFLINE = "Can't reach eido. Nothing was cleared."
const CHANGED = "Your inbox changed. Nothing was cleared."

function clearFailure(failure: Failure, total: number): Notice {
  const text = clearFailureText(failure, total)
  return failure.reason === "refused" && failure.code === "gate_refused"
    ? { text, link: RULES_LINK }
    : { text }
}

function clearFailureText(failure: Failure, total: number): string {
  if (failure.reason === "offline") return OFFLINE
  if (failure.reason === "refused")
    switch (failure.code) {
      case "connector_paused":
        return "A mail account is paused or needs its new setup approved. Nothing was cleared."
      case "gate_refused":
        return `eido refused this. ${RULES_HINT} Nothing was cleared.`
      case "gate_unavailable":
        return OFFLINE
      case "rate_limited":
      case "busy":
        return "eido is busy. Try again in a few minutes. Nothing was cleared."
      case "invalid":
        if (total > APPROVAL_MAX)
          return `One approval covers ${emails(APPROVAL_MAX)} at most. Turn a group off and clear it after.`
    }
  return "eido could not prepare this. Nothing was cleared."
}

const SIGN_NOTICE: Readonly<Partial<Record<Signed["status"], Notice>>> = {
  mismatch: {
    text: "What eido prepared is not what this card shows. Nothing was signed.",
  },
  offline: { text: "Can't reach eido. Nothing was signed." },
  warned: {
    text: "It has a warning. Look at it before you sign.",
    link: { label: "Waiting for you", href: thingHref("waiting") },
  },
  refused: {
    text: "eido refused this.",
    link: { label: "See why", href: thingHref("done") },
  },
  closed: {
    text: `${CLOSED_TEXT} ${RULES_HINT}`,
    link: RULES_LINK,
  },
  decided: {
    text: "This was decided already, its time was up, or a newer choice took its place. Nothing was signed here.",
  },
  unconfirmed: {
    text: "No answer from your Mac. This card shows where it stands.",
  },
}

type Sorts = ReadonlyMap<string, GateMailSortStatus>
type Answer = { id: string; result: Awaited<ReturnType<typeof loadSort>> }

/** The batches with the answers in, and which of them ended since they were last read. */
function withAnswers(before: Sorts, answers: readonly Answer[]) {
  const sorts = new Map(before)
  const ended: string[] = []
  for (const { id, result } of answers) {
    if (result.ok) {
      const was = before.get(id)?.state
      if (
        was !== undefined &&
        !SETTLED.has(was) &&
        SETTLED.has(result.value.state)
      )
        ended.push(id)
      sorts.set(id, result.value)
    }
    // The gate forgets a batch when its Undo runs out.
    else if (result.reason === "refused" && result.status === 404)
      sorts.delete(id)
  }
  return {
    sorts,
    ended,
    offline: answers.some(
      ({ result }) =>
        !result.ok && !(result.reason === "refused" && result.status === 404)
    ),
  }
}

/** The batches named by `ids`, read again for as long as one is under way. */
function useSorts(
  ids: readonly string[],
  /** Signed, or being signed: these can start at any moment, before the gate has answered. */
  expected: ReadonlySet<string>,
  onSettled: (ids: readonly string[]) => void
) {
  const [sorts, setSorts] = React.useState<Sorts>(() => new Map())
  const [offline, setOffline] = React.useState(false)
  const [reads, setReads] = React.useState(0)
  const known = React.useRef(sorts)
  const settled = React.useRef(onSettled)
  React.useEffect(() => {
    settled.current = onSettled
  })

  const refresh = React.useCallback(
    async (which: readonly string[], signal?: AbortSignal): Promise<Sorts> => {
      const answers = await Promise.all(
        which.map(async (id) => ({ id, result: await loadSort(id, signal) }))
      )
      if (signal?.aborted) return known.current
      if (
        answers.some(
          ({ result }) => !result.ok && result.reason === "signed_out"
        )
      ) {
        goToUnlock()
        return known.current
      }
      const next = withAnswers(known.current, answers)
      known.current = next.sorts
      setSorts(next.sorts)
      setOffline(next.offline)
      setReads((n) => n + 1)
      if (next.ended.length > 0) settled.current(next.ended)
      return next.sorts
    },
    []
  )

  const key = ids.join("\n")
  React.useEffect(() => {
    if (key === "") return
    const controller = new AbortController()
    void refresh(key.split("\n"), controller.signal)
    return () => controller.abort()
  }, [key, refresh])

  const moving = ids.filter((id) => {
    const state = sorts.get(id)?.state
    if (state === undefined) return offline
    return RUNNING.has(state) || (state === "waiting" && expected.has(id))
  })
  const due = (offline && moving.length === 0 ? ids : moving).join("\n")
  const patient =
    offline || moving.every((id) => sorts.get(id)?.state === "paused")
  React.useEffect(() => {
    if (due === "") return
    const controller = new AbortController()
    const timer = setTimeout(
      () => void refresh(due.split("\n"), controller.signal),
      patient ? WAIT_MS : POLL_MS
    )
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [due, patient, reads, refresh])

  return { sorts, offline, refresh }
}

/**
 * The batches the gate has, whoever proposed them and whenever. One it stops listing stays while
 * the card is open, so that how it ended can be read.
 */
function useListed() {
  const [ids, setIds] = React.useState<readonly string[]>([])
  const [offline, setOffline] = React.useState(false)
  const [reads, setReads] = React.useState(0)
  const take = React.useCallback(
    (result: Awaited<ReturnType<typeof loadSortIds>>) => {
      if (!result.ok && result.reason === "signed_out") return goToUnlock()
      if (result.ok)
        setIds((current) => [...new Set([...result.value, ...current])])
      setOffline(!result.ok)
      setReads((n) => n + 1)
    },
    []
  )
  const refresh = React.useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      const result = await loadSortIds(signal)
      if (!signal?.aborted) take(result)
    },
    [take]
  )
  React.useEffect(() => {
    const controller = new AbortController()
    void loadSortIds(controller.signal).then((result) => {
      if (!controller.signal.aborted) take(result)
    })
    return () => controller.abort()
  }, [take])
  React.useEffect(() => {
    if (!offline) return
    const controller = new AbortController()
    const timer = setTimeout(() => void refresh(controller.signal), WAIT_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [offline, reads, refresh])
  return { ids, offline, refresh }
}

/** Everything the inbox card shows and does: core's sorted inbox and the gate's batches of it. */
export function useInbox() {
  const [load, setLoad] = React.useState<Load>({ status: "loading" })
  const [notice, setNotice] = React.useState<Notice>()
  const [phase, setPhase] = React.useState<Phase>({ step: "idle" })
  /** Batches proposed on this visit, newest first; the gate lists them too once it is asked again. */
  const [proposed, setProposed] = React.useState<readonly string[]>([])
  const [signed, setSigned] = React.useState<ReadonlySet<string>>(new Set())
  /** Batches that ended while the card was open: their result goes first. */
  const [news, setNews] = React.useState<ReadonlySet<string>>(new Set())
  const [dropped, setDropped] = React.useState<ReadonlySet<string>>(new Set())
  const [reads, setReads] = React.useState(0)

  // Edits are saved one after another, and an answer that was on its way while one was made is
  // dropped: it does not hold that edit yet.
  const saves = React.useRef<Promise<boolean>>(Promise.resolve(true))
  const pending = React.useRef(0)
  /** Whether one of the edits now being saved was refused. */
  const unsaved = React.useRef(false)
  const asked = React.useRef(0)
  /** Core's last answer. None while the card shows an edit that no answer holds yet. */
  const latest = React.useRef<CoreApiCatchUp>(undefined)

  /** Shows an answer from core, unless an edit or a later question has overtaken it. */
  const take = React.useCallback(
    (
      question: number,
      result: Awaited<ReturnType<typeof loadCatchUp>>
    ): CoreApiCatchUp | undefined => {
      setReads((n) => n + 1)
      if (!result.ok) {
        if (result.reason === "signed_out") goToUnlock()
        else
          setLoad((current) =>
            current.status === "ready" ? current : { status: "failed" }
          )
        return undefined
      }
      if (question === asked.current && pending.current === 0) {
        latest.current = result.value
        setLoad({ status: "ready", data: result.value })
      }
      return result.value
    },
    []
  )
  const refresh = React.useCallback(
    async (signal?: AbortSignal): Promise<CoreApiCatchUp | undefined> => {
      const question = ++asked.current
      const result = await loadCatchUp(signal)
      return signal?.aborted ? undefined : take(question, result)
    },
    [take]
  )

  React.useEffect(() => {
    const controller = new AbortController()
    const question = ++asked.current
    void loadCatchUp(controller.signal).then((result) => {
      if (!controller.signal.aborted) take(question, result)
    })
    return () => controller.abort()
  }, [take])

  const data = load.status === "ready" ? load.data : undefined
  const working = data?.state === "reading" || data?.state === "sorting"
  React.useEffect(() => {
    if (!working) return
    const controller = new AbortController()
    const timer = setTimeout(() => void refresh(controller.signal), POLL_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [working, reads, refresh])

  const listed = useListed()
  const { refresh: refreshListed } = listed
  const ids = React.useMemo(
    () => [...new Set([...proposed, ...listed.ids])],
    [proposed, listed.ids]
  )
  const expected = new Set(signed)
  if (phase.step === "approval" && phase.signing)
    for (const { intentId } of phase.approvals) expected.add(intentId)
  const {
    sorts,
    offline,
    refresh: refreshSorts,
  } = useSorts(ids, expected, (finished) => {
    setNews((current) => new Set([...current, ...finished]))
    // The groups still count what the batch just took out, or put back.
    void readInbox().then(() => refresh())
  })

  const statuses = ids.flatMap((id) => {
    const status = sorts.get(id)
    if (status === undefined || dropped.has(id)) return []
    // Signed here, and the gate has not begun: another batch of the account goes first.
    return status.state === "waiting" && signed.has(id)
      ? [{ ...status, state: "running" as const }]
      : [status]
  })
  const active = statuses.filter(({ state }) => RUNNING.has(state))
  const settled = statuses.filter(({ state }) => SETTLED.has(state))
  const waiting = statuses.filter(({ state }) => state === "waiting")
  // Once the gate has said where they stand, the approval on screen is what it says waits.
  if (
    phase.step === "approval" &&
    !phase.signing &&
    phase.approvals.every(({ intentId }) => sorts.has(intentId))
  )
    setPhase({ step: "idle" })
  const approval =
    phase.step === "approval"
      ? phase
      : phase.step === "idle" && waiting.length > 0
        ? {
            approvals: waiting.map(waitingApproval),
            lists: waiting.every(namesSenders) ? waiting : undefined,
            signing: false,
          }
        : undefined

  const refreshAll = React.useCallback(async () => {
    await Promise.all([refresh(), refreshListed(), refreshSorts(ids)])
  }, [refresh, refreshListed, refreshSorts, ids])
  const paused =
    phase.step === "preparing" || (phase.step === "approval" && phase.signing)
  const readAll = React.useCallback(() => void refreshAll(), [refreshAll])
  useRefreshOnReturn(readAll, { paused })
  // What is decided here is told to the other cards, and what they decide is read here.
  const changed = useWorkChanged(readAll, { paused })
  React.useEffect(() => {
    if (news.size > 0) changed()
  }, [news, changed])

  const save = React.useCallback(
    (update: CoreApiCatchUpUpdate): Promise<boolean> => {
      setNotice(undefined)
      if (pending.current === 0) unsaved.current = false
      pending.current += 1
      asked.current += 1
      latest.current = undefined
      setLoad((current) =>
        current.status === "ready"
          ? { status: "ready", data: applyUpdate(current.data, update) }
          : current
      )
      const saved = saves.current.then(async () => {
        const result = await saveUpdate(update)
        pending.current -= 1
        if (!result.ok) {
          if (result.reason === "signed_out") {
            goToUnlock()
            return false
          }
          unsaved.current = true
          setNotice({ text: "That change was not saved. Try again." })
        }
        if (pending.current === 0) {
          const now = await refresh()
          // Also when a later question has overtaken this one: its answer holds the edits.
          if (pending.current === 0) latest.current ??= now
        }
        return result.ok
      })
      saves.current = saved
      return saved
    },
    [refresh]
  )

  const settle = async (outcome: Signed, approvals: readonly string[]) => {
    if (outcome.status === "signed_out") return goToUnlock()
    changed()
    if (outcome.status === "signed")
      setSigned((current) => new Set([...current, ...approvals]))
    if (outcome.status === "cancelled") {
      setPhase((current) =>
        current.step === "approval" ? { ...current, signing: false } : current
      )
      const [credential] = await Promise.all([
        loadCredentialStatus(),
        // It may have been approved elsewhere while the prompt was up.
        refreshSorts(approvals),
      ])
      return setNotice(
        credential.ok && !credential.status.enrolled
          ? {
              text: "This device has no passkey yet.",
              link: {
                label: "Set up this device",
                href: enrolUrl(thingHref("inbox")),
              },
            }
          : {
              text: "Cancelled. Nothing was cleared.",
              quiet: true,
              waits: approvals,
            }
      )
    }
    if (outcome.status === "unlisted")
      return setPhase({
        step: "approval",
        approvals: outcome.approvals,
        signing: false,
      })
    setPhase({ step: "idle" })
    const [now] = await Promise.all([
      refreshSorts(approvals),
      refresh(),
      // A newer batch may have taken its place.
      ...(outcome.status === "decided" ? [refreshListed()] : []),
    ])
    // What became of it matters only where the gate does not show the batch under way.
    const begun = approvals.every((id) => {
      const state = now.get(id)?.state
      return state !== undefined && (RUNNING.has(state) || SETTLED.has(state))
    })
    const isShown =
      outcome.status === "unconfirmed" || outcome.status === "decided"
    if (!isShown || !begun) setNotice(SIGN_NOTICE[outcome.status])
  }

  /** Turns the approvals down, so nothing waits that the card no longer shows. */
  const drop = async (approvals: readonly string[]): Promise<boolean> => {
    const results = await Promise.all(
      approvals.map((intentId) => rejectIntent(intentId))
    )
    const gone = approvals.filter((_, index) => results[index]?.ok === true)
    setDropped((current) => new Set([...current, ...gone]))
    return gone.length === approvals.length
  }

  /** Puts what is about to be signed on screen, under the prompt. */
  const showSigning = (
    approvals: SortApproval[],
    lists: GateMailSortStatus[]
  ) =>
    // On screen before the prompt goes up over it, not whenever React comes to it.
    flushSync(() =>
      setPhase({ step: "approval", approvals, lists, signing: true })
    )

  const clear = async () => {
    if (data === undefined || phase.step !== "idle") return
    setPhase({ step: "preparing" })
    // After an edit, only core's next answer says which messages the groups hold.
    let held: CoreApiCatchUp | undefined = data
    if (latest.current === undefined) {
      await saves.current
      if (unsaved.current) {
        // It has said so, and the numbers on the button were not true.
        unsaved.current = false
        return setPhase({ step: "idle" })
      }
      held = latest.current ?? (await refresh())
    }
    setNotice(undefined)
    const stop = (why: Notice) => {
      setNotice(why)
      setPhase({ step: "idle" })
    }
    const other = (now?: CoreApiCatchUp) =>
      stop({ text: CHANGED, lines: now && differences(data, now) })
    if (held === undefined) return stop({ text: OFFLINE })
    const shown = included(data.groups)
    const groups = shown.flatMap(({ id, count, change }) => {
      const digest = held.groups.find((group) => group.id === id)?.digest
      return digest === undefined ? [] : [{ id, count, change, digest }]
    })
    if (groups.length < shown.length) return other(held)
    const result = await requestClear({ groups })
    if (!result.ok) {
      if (result.reason === "signed_out") return goToUnlock()
      if (result.reason === "refused" && result.code === "changed")
        return other(await refresh())
      const total = shown.reduce((sum, group) => sum + group.count, 0)
      // The batch may wait at the gate all the same, when only the answer was lost.
      await refreshListed()
      return stop(clearFailure(result, total))
    }
    const intentIds = result.value.intents.map(({ intentId }) => intentId)
    setProposed((current) => [...intentIds, ...current])
    const outcome = await signSort(
      intentIds,
      (approvals) => coversExactly(approvals, shown),
      showSigning
    )
    if (outcome.status === "mismatch") await drop(intentIds)
    await settle(outcome, intentIds)
  }

  /** Asks for the signature again, for exactly the approval on screen. */
  const approve = async () => {
    if (approval === undefined || approval.signing) return
    const { approvals, lists } = approval
    const intentIds = approvals.map(({ intentId }) => intentId)
    setNotice(undefined)
    setPhase({ step: "approval", approvals, lists, signing: true })
    await settle(
      await signSort(
        intentIds,
        (now) => sameApprovals(now, approvals),
        showSigning
      ),
      intentIds
    )
  }

  /** Back to the groups. */
  const change = async () => {
    if (approval === undefined || approval.signing) return
    setNotice(undefined)
    setPhase({ step: "preparing" })
    const approvals = approval.approvals.map(({ intentId }) => intentId)
    const gone = await drop(approvals)
    changed()
    const now = gone ? sorts : await refreshSorts(approvals)
    setPhase({ step: "idle" })
    const left = approvals.filter((id) => now.get(id)?.state === "waiting")
    if (!gone && left.length > 0)
      setNotice({ text: "Couldn't turn it down. It still waits.", waits: left })
    await refreshAll()
  }

  const readAgain = async () => {
    setNotice(undefined)
    const result = await readInbox()
    if (!result.ok && result.reason === "signed_out") return goToUnlock()
    if (!result.ok)
      setNotice({ text: "Couldn't read the inbox. Try again in a moment." })
    await refresh()
  }

  /** Stop or Undo. False when the gate did not take it; the batch's state is read either way. */
  const act = async (
    intentId: string,
    action: "stop" | "undo",
    group?: number
  ): Promise<boolean> => {
    const result = await (action === "stop"
      ? stopSort(intentId)
      : undoSort(intentId, group))
    if (!result.ok && result.reason === "signed_out") {
      goToUnlock()
      return false
    }
    await refreshSorts([intentId])
    return result.ok
  }

  return {
    load,
    data,
    notice: notice?.waits?.some((id) => {
      const state = sorts.get(id)?.state
      return state !== undefined && state !== "waiting"
    })
      ? undefined
      : notice,
    busy: phase.step !== "idle",
    approval,
    active,
    news: settled.filter(
      ({ intentId }) => news.has(intentId) || signed.has(intentId)
    ),
    earlier: settled.filter(
      ({ intentId }) => !news.has(intentId) && !signed.has(intentId)
    ),
    gateOffline: offline || listed.offline,
    retry: () => {
      setLoad({ status: "loading" })
      void refresh()
    },
    save,
    clear,
    approve,
    change,
    readAgain,
    act,
  }
}

export type Inbox = ReturnType<typeof useInbox>
