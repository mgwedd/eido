"use client"

import * as React from "react"
import { ChevronRight, Plus, Search, ShieldAlert, Undo2 } from "lucide-react"

import {
  ACCESS_AREAS,
  areaThing,
  groupThing,
  seeInWords,
  type AccessArea,
  type AccessConfirm,
  type GateAccessGroup,
  type GateAccessRules,
  type GateAccessSuggestion,
  type GateAccessValue,
  type GateAccessView,
} from "@eido/schemas"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@eido/ui/components/input-group"
import { cn } from "@eido/ui/lib/utils"
import {
  AccessBar,
  isFeltByNobody,
  noticeOf,
  goneWords,
  NOTHING_CHANGES,
  shortList,
  switchedOnWords,
  type BarNotice,
  type DraftWords,
} from "@/components/access/access-bar"
import type { TryAccess } from "@/components/access/access-bench"
import { AccessCarried } from "@/components/access/access-carried"
import { AccessChanges } from "@/components/access/access-changes"
import { AccessDial } from "@/components/access/access-dial"
import {
  AccessGraph,
  type AccessSelection,
} from "@/components/access/access-graph"
import { AccessGroupForm } from "@/components/access/access-group-form"
import {
  AccessGroupList,
  findThings,
} from "@/components/access/access-group-list"
import {
  AccessGuide,
  NEW_RULE,
  RuleHead,
  RuleRest,
  type GuidePick,
} from "@/components/access/access-panel"
import { AccessPromises } from "@/components/access/access-promises"
import { AccessSuggestions } from "@/components/access/access-suggestions"
import { InfoTip } from "@/components/info-tip"
import { Dot } from "@/components/things/marks"
import { useUnsavedWork } from "@/components/things/context"
import { useDrops, type CountDrops } from "@/hooks/use-drops"
import { useSettled } from "@/hooks/use-settled"
import {
  useSwitchedOn,
  type AskSwitchedOn,
  type SwitchesOn,
} from "@/hooks/use-switched-on"
import { adviceFor } from "@/lib/access/advice"
import type { AccessSave } from "@/lib/access/api"
import {
  aloud,
  aboutWords,
  changeRows,
  dialWords,
  goneRules,
  outsideNames,
  ruleName,
} from "@/lib/access/changes"
import {
  carriedFor,
  changesOf,
  closePair,
  drawLine,
  graphParties,
  levelAt,
  lineOf,
  nameOf,
  partiesOf,
  partsOf,
  placeOf,
  removeGroup,
  sameRules,
  saveGroup,
  saveStrength,
  shownExtras,
  stillGives,
  stopArea,
  withSuggestion,
  type AccessPair,
} from "@/lib/access/draft"
import { signedGroupChanges } from "@/lib/access/holdings"
import { beforeClosing, putBack, waitingIn } from "@/lib/access/extra"
import {
  fillBlank,
  placeRule,
  type Filled,
  type Placed,
} from "@/lib/access/sentence"
import { exact } from "@/lib/replies/plain"
import { nextDraft, startDraft } from "@/lib/access/state"

type Side =
  | { kind: "pair" }
  | { kind: "guide"; from: number; resume?: GuidePick }
  /**
   * `fills`: the blank of the sentence that what is added goes into. `guide`: the step of the guide
   * it is added for, which goes on after it.
   */
  | {
      kind: "group"
      editing?: GateAccessGroup
      fills?: "topic" | "who"
      name?: string
      guide?: { from: number; pick: GuidePick }
    }

/** What saving came to when it worked, for the notice that takes the focus. */
export const savedNotice = (strength: AccessConfirm): BarNotice => ({
  role: "status",
  text:
    strength === "passkey"
      ? "Done. The new rules are in force."
      : "Done. It took effect at once.",
})

/** How long nothing has to change before it is read out. */
export const READ_OUT_MS = 900

const pairKey = ({ thing, party }: AccessPair) => `${thing} ${party}`

const SENTENCE = "[data-sentence]"
/** The button that goes on from a change: to the list, to put it in force, or to ask what it does. */
const NEXT = "[data-next]:not(:disabled), [data-next] button"

/** What a draft would do, in one breath. */
function inWords(
  words: DraftWords,
  switches: SwitchesOn,
  strength: AccessConfirm
): string {
  const { dial, opens, closes, groups, gone } = words
  const rows = opens.length > 0 ? opens : closes
  const on =
    switches.state === "known" ? switchedOnWords(switches.tools) : undefined
  const said = [
    dial === undefined ? "" : `${dial}.`,
    isFeltByNobody(words, switches) ? NOTHING_CHANGES : "",
    rows.length > 0
      ? `${opens.length > 0 ? "Opens" : "Closes"}: ${shortList(rows.map(({ name, text }) => `${name}, ${text}`))}.`
      : gone.length > 0
        ? goneWords(gone)
        : "",
    groups.length === 0
      ? ""
      : `People and topics: ${shortList(groups.map(({ name, what }) => `${name}, ${what.toLowerCase()}`))}.`,
    on ?? "",
    strength === "passkey" ? "Needs your passkey." : "",
  ].filter((part) => part !== "")
  return aloud(exact(said.join(" ")))
}

/** The rule to open on. `by` "party" draws everything that party gets, not only this one. */
export type AccessStart = AccessPair & Partial<Pick<AccessSelection, "by">>

export type AccessEditorProps = {
  /**
   * The rules in force. After it opens, the editor keeps what the gate answers to a save; a newer
   * read shows at once, under a draft that is not lost.
   */
  view: GateAccessView
  /**
   * A card in the chat holds the dial, the graph, the rule selected and what is not saved yet.
   * Everything else is at full size, over the same draft.
   */
  size?: "card" | "full"
  /** From a card: the same editor, full size. */
  onOpenFull?: () => void
  /** The rule to open on, for a card or a chat message about one. */
  start?: AccessStart
  /** What was just done elsewhere, such as in the list of new defaults. */
  notice?: BarNotice
  /** What was left unsaved when this was last open, to go on from. */
  unsaved?: GateAccessRules
  /** The draft as it changes, or undefined when it is what is in force. */
  onDraft?: (value: GateAccessValue | undefined) => void
  /** Goes to the new defaults, while the owner has not answered them. */
  onReview?: () => void
  onSave: (
    value: GateAccessValue,
    strength: AccessConfirm
  ) => Promise<AccessSave>
  /** Resolves with the rules in force, or undefined when it was not recorded. */
  onDecline: (id: string) => Promise<GateAccessView | undefined>
  onTry: TryAccess
  /** How many waiting changes a closing would let go of; without it the rough count is shown. */
  onDrops?: CountDrops
  /** What the owner had switched off and signing the draft switches on again. */
  onSwitchedOn: AskSwitchedOn
}

/**
 * Who gets what (ADR 0023): the one editor for the access rules. The sentence, the dials and the
 * graph all show and change one draft. It reads and saves nothing by itself, so the same component
 * fits a page, a dialog and a chat message, and everything it says about access comes from the
 * shared rules the gate and core enforce.
 */
export function AccessEditor({
  view: read,
  size = "full",
  start,
  onOpenFull,
  notice: first,
  unsaved,
  onDraft,
  onReview,
  onSave,
  onDecline,
  onTry,
  onDrops,
  onSwitchedOn,
}: AccessEditorProps) {
  const compact = size === "card"
  /** How many groups and combinations the graph draws. */
  const room = compact ? 1 : 5
  const [{ view, draft, past }, dispatch] = React.useReducer(
    nextDraft,
    read,
    (from) => startDraft(from, unsaved)
  )
  const [selection, setSelection] = React.useState<AccessSelection>(() => {
    const opened = start ?? {
      thing: areaThing("email"),
      party: "claude",
      by: "party",
    }
    return {
      by: "thing",
      ...opened,
      area: placeOf(read.rules, opened.thing, "email").area,
    }
  })
  const [side, setSide] = React.useState<Side>({ kind: "pair" })
  const [query, setQuery] = React.useState("")
  const [listed, setListed] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<BarNotice | null>(first ?? null)
  /** Everything the draft opens is on screen, in place of the rules. */
  const [listing, setListing] = React.useState(false)
  /** What came of joining or filling in something that was there already. */
  const [said, setSaid] = React.useState<string | null>(null)
  /** The draft the gate said opens something. It stays with the passkey until it changes. */
  const [refused, setRefused] = React.useState<typeof draft | null>(null)
  /** Recommendations already made: each is said once, when its line is drawn. */
  const [advised, setAdvised] = React.useState<ReadonlySet<string>>(new Set())
  const [advice, setAdvice] = React.useState<{
    pair: string
    text: string
  } | null>(null)
  const root = React.useRef<HTMLDivElement>(null)
  /** What gets the focus once the next screen is there. */
  const focus = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (focus.current === null) return
    const found = root.current?.querySelector<HTMLElement>(focus.current)
    // The bar can be a moment later than the draft it is about.
    if (found == null) return
    focus.current = null
    found.focus()
  })
  const find = React.useRef<HTMLInputElement>(null)

  const saved = view.rules
  const parties = React.useMemo(() => partiesOf(saved, draft), [saved, draft])
  const drawnParties = React.useMemo(
    () => graphParties(parties, [saved, draft], selection.party),
    [parties, saved, draft, selection.party]
  )
  // A group can be gone after an undo; its line then shows on the area it was looked at in.
  const thing =
    partsOf(draft, selection.thing) === undefined
      ? areaThing(selection.area)
      : selection.thing
  const shown = React.useMemo(
    () => ({ ...selection, thing }),
    [selection, thing]
  )
  const party = parties.find((one) => one.id === selection.party) ?? parties[0]
  // With hundreds of rules this takes longer than a frame, so a drag moves the dial first. The bar
  // speaks of these rules and its button puts these in force, never what the dial is at by then.
  const settled = React.useDeferredValue(draft)
  const changes = React.useMemo(
    () => changesOf(saved, settled),
    [saved, settled]
  )
  const { rest } = React.useMemo(
    () => shownExtras(saved, settled, thing, room),
    [saved, settled, thing, room]
  )
  const edited = !sameRules(saved, draft)
  useUnsavedWork(edited)
  const pending = !sameRules(saved, settled) || !view.verified
  const { hash } = view
  React.useEffect(() => {
    onDraft?.(edited ? { rules: draft, replaces: hash } : undefined)
  }, [onDraft, edited, draft, hash])
  const strength: AccessConfirm =
    refused === settled ? "passkey" : saveStrength(view, settled, changes)
  const carried = (view.carried ?? []).length > 0
  // What a closing would drop of what waits. The gate is asked only where something waits.
  const shownParty = party?.id ?? ""
  const whole = thing === areaThing(shown.area)
  const { stops, still } = React.useMemo(() => {
    const pair = { thing, party: shownParty }
    const reads = party?.reads === true
    const { see, act } = levelAt(
      draft,
      placeOf(draft, thing, shown.area),
      shownParty
    )
    // Worked out only when it is asked: with hundreds of rules it takes a moment.
    const still = (reads ? see : act) > 0 ? [] : stillGives(draft, pair)
    const gets = (reads && see > 0) || act > 0
    const more =
      still.length > 0 || (carried && carriedFor(shownParty, shown.area))
    return { still, stops: !compact && (gets || (whole && more)) }
  }, [draft, thing, shownParty, party, shown.area, whole, carried, compact])
  /** What the buttons beside the rule close, together. */
  const shuts = React.useMemo(
    () => [
      ...(stops ? [{ thing, party: shownParty }] : []),
      ...still.map(({ pair }) => pair),
    ],
    [stops, still, thing, shownParty]
  )
  const waits = sumOf(
    [
      ...new Set([
        ...(stops ? [shown.area] : []),
        ...still.flatMap(({ areas }) => areas),
      ]),
    ].map((area) => waitingIn(view, shownParty, area))
  )
  const asks = waits !== undefined && waits > 0 && !edited && view.verified
  const closing = React.useMemo(
    () => (asks ? shut(saved, shuts, carried) : undefined),
    [asks, saved, shuts, carried]
  )
  const dropped = useDrops(closing, view.hash, onDrops)
  // A rule closed since the last signature offers the way back, also after the page was left.
  const closed = React.useMemo(
    () =>
      edited || notice?.action !== undefined
        ? undefined
        : beforeClosing(view, { thing, party: shownParty }, shown.area),
    [edited, notice, view, thing, shownParty, shown.area]
  )
  const drops = useDrops(
    edited && strength === "tap" && (view.waiting ?? []).length > 0
      ? settled
      : undefined,
    view.hash,
    onDrops
  )

  const switches = useSwitchedOn(
    pending && strength === "passkey" ? settled : undefined,
    view,
    onSwitchedOn
  )
  /** What the bar says is not all of what the draft would do yet. */
  const held = settled !== draft || switches.state !== "known"

  // Read again since: what the gate says now is in force, whatever is on screen.
  const [seen, setSeen] = React.useState(read)
  if (read !== seen) {
    setSeen(read)
    if (read.hash !== view.hash)
      dispatch({ type: "adopt", view: read, keep: edited })
  }

  function edit(
    rules: GateAccessRules,
    hold?: string,
    pair: AccessPair = shown
  ) {
    setNotice(null)
    setSaid(null)
    dispatch({
      type: "edit",
      rules,
      ...(hold === undefined ? {} : { hold }),
    })
    const key = pairKey(pair)
    // Only a rule the owner is drawing now, and only once for it.
    if (lineOf(saved, pair) !== undefined || lineOf(rules, pair) === undefined)
      return
    const text = adviceFor(
      rules,
      pair,
      levelAt(rules, placeOf(rules, pair.thing, selection.area), pair.party)
    )
    if (text === undefined || advised.has(key)) return
    setAdvised(new Set(advised).add(key))
    setAdvice({ pair: key, text })
  }

  function select(next: AccessSelection) {
    setSelection({
      ...next,
      area: placeOf(draft, next.thing, next.area).area,
    })
    setSaid(null)
    if (pairKey(next) !== pairKey(shown)) setAdvice(null)
  }

  /** Shows one rule, from the list, the dial or a suggestion, and puts the focus on it. */
  function open(pair: AccessPair) {
    select({ ...pair, by: "thing", area: shown.area })
    setSide({ kind: "pair" })
    setListed(false)
    setQuery("")
    focus.current = SENTENCE
  }

  /** Shows the rule somewhere else, with the draft that puts it there. */
  function show(
    placed: Placed | undefined,
    by: AccessSelection["by"] = "thing"
  ) {
    if (placed === undefined) return
    edit(placed.rules, undefined, placed.at)
    setSelection({ ...placed.at, by })
    if (placed.met === true) setSaid("There is a rule for this already.")
  }

  const fill = (filled: Filled) =>
    show(fillBlank(draft, saved, shown, filled), shown.by)

  /** Takes what a save came to, or what a later look at the rules said it came to. */
  function settle(
    outcome: AccessSave,
    how: {
      /** Leaves what else is in the draft as it is. */
      keep: boolean
      done: (view: GateAccessView) => BarNotice
      then?: () => void
    }
  ) {
    setBusy(false)
    if (outcome.status === "saved") {
      dispatch({ type: "adopt", view: outcome.view, keep: how.keep })
      how.then?.()
      setAdvice(null)
      setAdvised(new Set())
      setListing(false)
      setNotice(how.done(outcome.view))
      return
    }
    if (outcome.status === "stale")
      dispatch({ type: "adopt", view: outcome.view, keep: true })
    if (outcome.status === "opens") setRefused(settled)
    setNotice(noticeOf(outcome, (next) => settle(next, how)))
  }

  function putBackDraft(rules: GateAccessRules) {
    edit(rules)
    setSide({ kind: "pair" })
    focus.current = NEXT
  }

  /**
   * A notice with the way back: it puts the rules from before in the draft, to be signed, because
   * what was closed takes the passkey to open. To-do changes that ran from an earlier setting have
   * ended for good, so where only those were stopped there is no way back to offer.
   */
  function withPutBack(
    notice: BarNotice,
    before: GateAccessRules,
    { rules }: GateAccessView
  ): BarNotice {
    const back = putBack(before, rules)
    return changesOf(rules, back).length === 0
      ? notice
      : {
          ...notice,
          action: {
            label: "Put back",
            run: () => putBackDraft(back),
          },
        }
  }

  /** Puts in force exactly the rules the words beside the button are about. */
  async function save() {
    if (held) return
    setBusy(true)
    setNotice(null)
    const outcome = await onSave(
      { rules: settled, replaces: view.hash },
      strength
    )
    settle(outcome, {
      keep: false,
      done: (next) =>
        strength === "tap" && changes.length > 0
          ? withPutBack(savedNotice(strength), saved, next)
          : savedNotice(strength),
    })
  }

  /**
   * Closes rules at once, on the one press. It sends the rules in force and never the draft, so it
   * can open nothing; the draft is closed with them. Where nothing of it is in force yet, only the
   * draft changes.
   */
  async function stop(pairs: readonly AccessPair[]) {
    const inForce = shut(saved, pairs, carried)
    if (!view.verified || sameRules(inForce, saved)) {
      edit(shut(draft, pairs, carried))
      focus.current = SENTENCE
      return
    }
    setBusy(true)
    setNotice(null)
    setSaid(null)
    const outcome = await onSave({ rules: inForce, replaces: view.hash }, "tap")
    settle(outcome, {
      keep: edited,
      ...(edited
        ? {
            then: () =>
              dispatch({ type: "edit", rules: shut(draft, pairs, carried) }),
          }
        : {}),
      done: (next) =>
        withPutBack({ role: "status", text: stoppedText(pairs) }, draft, next),
    })
  }

  /** "Claude gets nothing from email now." */
  function stoppedText(pairs: readonly AccessPair[]): string {
    const [pair] = pairs
    const who = parties.find((one) => one.id === pair?.party)
    const about = pairs.map((one) => aboutWords(draft, one.thing)).join(" or ")
    if (who === undefined) return "Done. It took effect at once."
    return who.reads
      ? `${who.name} gets nothing ${about} now.`
      : `${who.name} changes nothing ${about.replace(/^from /, "in ")} now.`
  }

  function apply(suggestion: GateAccessSuggestion) {
    const rules = withSuggestion(draft, suggestion.line)
    if (rules === undefined) return
    edit(rules, undefined, suggestion.line)
    open(suggestion.line)
  }

  async function decline(id: string): Promise<boolean> {
    const next = await onDecline(id)
    if (next === undefined) return false
    dispatch({ type: "adopt", view: next, keep: true })
    return true
  }

  const words = React.useMemo((): DraftWords | undefined => {
    if (!pending) return undefined
    const rows = changeRows(saved, settled, changes)
    const outside = outsideNames(settled, rows)
    const dial = view.verified ? dialWords(saved, settled) : undefined
    const roughly = parties
      .flatMap((one) =>
        ACCESS_AREAS.map((area) => {
          const act = (rules: GateAccessRules) =>
            levelAt(rules, { area, groups: [] }, one.id).act
          return act(saved) > 0 && act(settled) === 0
            ? (waitingIn(view, one.id, area) ?? 0)
            : 0
        })
      )
      .reduce((sum, count) => sum + count, 0)
    return {
      ...(dial === undefined ? {} : { dial }),
      opens: rows.filter((row) => row.wider),
      closes: rows.filter((row) => !row.wider),
      groups: signedGroupChanges(view, settled),
      gone: goneRules(saved, settled),
      drops: drops ?? roughly,
      ...(outside === undefined ? {} : { outside }),
    }
  }, [pending, saved, settled, changes, parties, view, drops])
  // Read out once the owner stops changing things, and not at every step of a drag.
  const readOut = useSettled(
    words === undefined ? "" : inWords(words, switches, strength),
    READ_OUT_MS
  )

  if (party === undefined) return null
  const common = {
    saved,
    draft,
    selection: shown,
    party,
    parties,
    onEdit: edit,
    onRelease: () => dispatch({ type: "release" }),
    onSelect: select,
    onFill: fill,
    onAdd: (fills: "topic" | "who", name: string) =>
      setSide({ kind: "group", fills, name }),
    onTry,
  }
  const tip = advice?.pair === pairKey(shown) ? advice.text : null
  const listOpen = listed || query.trim() !== ""
  const openList = () => {
    setListed(true)
    find.current?.focus()
  }
  const toRule = () => {
    setSide({ kind: "pair" })
    focus.current = SENTENCE
  }

  if (listing && words !== undefined)
    return (
      <div ref={root} className="@container/access flex flex-col bg-background">
        <AccessChanges
          words={words}
          switches={switches}
          strength={strength}
          busy={busy}
          held={held}
          notice={notice}
          onSave={save}
          onBack={() => {
            setListing(false)
            setNotice(null)
            focus.current = NEXT
          }}
        />
      </div>
    )

  const suggested = (
    <AccessSuggestions
      suggestions={compact ? view.suggestions.slice(0, 1) : view.suggestions}
      onApply={apply}
      onDecline={decline}
    />
  )
  const rule = (
    <div
      key="rule"
      role="region"
      aria-label="Rule"
      className={cn(
        "flex flex-col px-4",
        compact
          ? "gap-2 border-t py-3"
          : "gap-4 py-4 @4xl/access:col-start-2 @4xl/access:border-l @4xl/access:px-5"
      )}
    >
      {side.kind === "guide" && !compact ? (
        <AccessGuide
          {...common}
          key={side.from}
          from={side.from}
          {...(side.resume === undefined ? {} : { resume: side.resume })}
          advice={tip}
          onAddTo={(fills, pick) =>
            setSide({
              kind: "group",
              fills,
              guide: { from: side.from, pick },
            })
          }
          onPlace={(pick, again) => {
            const placed = placeRule(draft, shown, pick, {
              moves: again,
              draws: pick.topic !== undefined || pick.who !== undefined,
            })
            show(placed)
            return (
              placed !== undefined &&
              (again || lineOf(draft, placed.at) === undefined)
            )
          }}
          onDone={(review) => {
            setSide({ kind: "pair" })
            focus.current = review && edited ? NEXT : SENTENCE
          }}
        />
      ) : side.kind === "group" ? (
        <AccessGroupForm
          key={`${side.editing?.id ?? "new"} ${side.fills ?? ""} ${side.name ?? ""}`}
          rules={draft}
          {...(side.fills === undefined ? {} : { fills: side.fills })}
          {...(side.name === undefined ? {} : { name: side.name })}
          {...(side.editing === undefined ? {} : { editing: side.editing })}
          onSave={(group) => {
            const rules = saveGroup(draft, group)
            if (side.guide !== undefined) {
              const { from, pick } = side.guide
              edit(rules)
              setSide({
                kind: "guide",
                from,
                resume: {
                  ...pick,
                  ...(side.fills === "topic"
                    ? { topic: group.id }
                    : { who: group.id }),
                },
              })
              return
            }
            const pair = { thing: groupThing(group.id), party: party.id }
            const filled =
              side.fills === undefined
                ? undefined
                : fillBlank(rules, saved, shown, {
                    blank: side.fills,
                    id: group.id,
                  })
            show(
              filled ?? {
                rules,
                at: {
                  ...pair,
                  area: placeOf(rules, pair.thing, shown.area).area,
                },
              }
            )
            toRule()
          }}
          onCancel={() =>
            side.guide === undefined
              ? toRule()
              : setSide({
                  kind: "guide",
                  from: side.guide.from,
                  resume: side.guide.pick,
                })
          }
        />
      ) : (
        <>
          <RuleHead
            {...common}
            compact={compact}
            onEdit={(rules) => {
              edit(rules)
              focus.current = SENTENCE
            }}
            advice={tip}
            waiting={
              dropped ??
              ((whole && stops) || waits === undefined || waits === 0
                ? waits
                : "some")
            }
            stops={stops}
            still={still}
            busy={busy}
            onNew={() => setSide({ kind: "guide", from: NEW_RULE })}
            onStop={stop}
            {...(closed === undefined
              ? {}
              : { onPutBack: () => putBackDraft(closed) })}
          />
          <p role="status" className="text-sm empty:hidden">
            {said}
          </p>
        </>
      )}
    </div>
  )
  const picture = (
    <div
      key="graph"
      className={cn(
        "relative",
        !compact &&
          "border-t @4xl/access:col-start-1 @4xl/access:row-span-2 @4xl/access:row-start-1 @4xl/access:border-t-0"
      )}
    >
      <AccessGraph
        saved={saved}
        draft={draft}
        parties={drawnParties}
        selection={shown}
        room={room}
        compact={compact}
        onSelect={(pick) => {
          setSide({ kind: "pair" })
          select({ ...shown, ...pick })
        }}
        onConnect={(pair) => {
          setSide({ kind: "pair" })
          select({ ...pair, by: "thing", area: shown.area })
          const rules = drawLine(draft, pair, shown.area)
          if (rules === draft) setSaid(joinedAlready(draft, pair, shown.area))
          else edit(rules, undefined, pair)
        }}
        onClosePair={(pair) => {
          select({ ...shown, ...pair })
          const area = ACCESS_AREAS.find((one) => areaThing(one) === pair.thing)
          edit(
            area === undefined
              ? closePair(
                  draft,
                  pair,
                  parties.find((one) => one.id === pair.party)?.reads === true
                )
              : stopArea(draft, { party: pair.party, area }, { carried }),
            undefined,
            pair
          )
        }}
        {...(compact ? {} : { onMore: openList })}
      />
      {listOpen && !compact ? (
        <AccessGroupList
          rules={draft}
          query={query}
          area={shown.area}
          party={party}
          onPick={(picked) => open({ thing: picked, party: party.id })}
          onAdd={(name) => {
            setQuery("")
            setListed(false)
            setSide({ kind: "group", name })
          }}
          onClose={() => {
            setListed(false)
            setQuery("")
            find.current?.focus()
          }}
        />
      ) : null}
    </div>
  )

  // While a change is being confirmed nothing moves under it.
  const controls = (
    <div inert={busy} className="flex flex-col">
      {view.verified ? null : (
        <Alert variant="destructive" className="m-4 w-auto">
          <ShieldAlert aria-hidden />
          <AlertDescription>
            Your rules could not be checked. Nothing leaves your Mac and eido
            asks before every step. Set what you want, then sign.
          </AlertDescription>
        </Alert>
      )}
      {compact ? null : suggested}
      {compact ? null : (
        <div className="flex flex-wrap items-center gap-2 px-4 py-3 @2xl/access:px-6">
          <InputGroup className="h-11 max-w-72 flex-[1_1_11rem]">
            <InputGroupAddon>
              <Search aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              ref={find}
              aria-label="Find a person, topic or area"
              placeholder="Find"
              autoComplete="off"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && listOpen) {
                  event.stopPropagation()
                  setQuery("")
                  setListed(false)
                }
                if (event.key !== "Enter") return
                event.preventDefault()
                const [first] = findThings(draft, query)[0]?.things ?? []
                if (query.trim() !== "" && first !== undefined)
                  open({ thing: first, party: party.id })
              }}
            />
          </InputGroup>
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() => setSide({ kind: "group" })}
          >
            <Plus aria-hidden />
            Add
          </Button>
          <div className="ml-auto flex gap-2">
            <Button
              variant="ghost"
              className="min-h-11"
              disabled={past.length === 0}
              onClick={() => {
                setNotice(null)
                dispatch({ type: "undo" })
                // With nothing left to undo the button goes quiet and would lose the focus.
                if (past.length === 1) focus.current = SENTENCE
              }}
            >
              <Undo2 aria-hidden />
              Undo
            </Button>
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => setSide({ kind: "guide", from: 1 })}
            >
              Guide me
            </Button>
          </div>
        </div>
      )}
      <AccessDial
        saved={saved}
        draft={draft}
        compact={compact}
        onEdit={edit}
        onRelease={common.onRelease}
        onSelect={open}
        onMore={openList}
      />
      {view.verified && (carried || (!view.chosen && !compact)) ? (
        <div className="flex flex-col border-b px-4 pb-1 @2xl/access:px-6">
          {compact ? null : (
            <p className="flex min-h-11 items-center gap-1 text-sm text-muted-foreground">
              Your earlier settings
              <InfoTip label="About your earlier settings">
                These rules match what you had set before. They open nothing
                new.
              </InfoTip>
            </p>
          )}
          <AccessCarried
            view={view}
            ends="After you sign, only your rules count."
            onSave={onSave}
            onEnded={(next) => {
              dispatch({ type: "adopt", view: next, keep: edited })
              setNotice(savedNotice("tap"))
            }}
            onStale={(next) =>
              dispatch({ type: "adopt", view: next, keep: true })
            }
          />
        </div>
      ) : null}
      {/* A card leads with the picture. At full size on a narrow screen the rule comes first, then the
          graph, then the rest of the rule. */}
      <div
        className={
          compact
            ? "flex flex-col"
            : "grid @4xl/access:grid-cols-[minmax(0,1fr)_23rem] @4xl/access:grid-rows-[auto_1fr]"
        }
      >
        {compact ? [picture, rule] : [rule, picture]}
        {side.kind === "pair" && !compact ? (
          <div
            role="region"
            aria-label="Test and settings of the rule"
            className="flex flex-col gap-4 border-t px-4 py-4 @4xl/access:col-start-2 @4xl/access:border-t-0 @4xl/access:border-l @4xl/access:px-5 @4xl/access:pt-0"
          >
            <RuleRest
              {...common}
              onChangeGroup={(group) =>
                setSide({ kind: "group", editing: group })
              }
              onRemoveGroup={(group) => {
                edit(removeGroup(draft, group.id))
                focus.current = SENTENCE
              }}
            />
          </div>
        ) : null}
      </div>
      {compact ? suggested : null}
      {/* Its answer replaces all the rules, so a draft over them comes first. */}
      {onReview === undefined || edited ? null : (
        <div className="border-t px-4 @2xl/access:px-6">
          <Button
            variant="ghost"
            className="min-h-12 w-full justify-start gap-3 px-0"
            onClick={onReview}
          >
            <Dot mark="waits" />
            <span className="flex-1 text-left">See the new defaults</span>
            <ChevronRight aria-hidden className="text-muted-foreground" />
          </Button>
        </div>
      )}
      {!compact ? (
        <AccessPromises />
      ) : rest > 0 ? (
        <Button
          variant="ghost"
          className="mx-1.5 mb-1 min-h-11 self-start text-muted-foreground"
          onClick={onOpenFull}
        >
          {`${String(rest)} more`}
          <ChevronRight aria-hidden />
        </Button>
      ) : null}
    </div>
  )

  return (
    <div ref={root} className="@container/access flex flex-col bg-background">
      {controls}
      <AccessBar
        {...(words === undefined ? {} : { words })}
        switches={switches}
        strength={strength}
        action={
          strength === "passkey"
            ? changes.some((change) => change.wider)
              ? "Allow"
              : "Sign"
            : "Save"
        }
        busy={busy}
        held={held}
        notice={notice}
        onSave={save}
        onList={() => {
          setNotice(null)
          setListing(true)
        }}
        {...(edited
          ? {
              onDiscard: () => {
                setNotice(null)
                dispatch({ type: "discard" })
                focus.current = SENTENCE
              },
            }
          : {})}
      />
      <p role="status" className="sr-only">
        {ruleName(draft, shown)}
      </p>
      <p role="status" data-read-out className="sr-only">
        {readOut}
      </p>
    </div>
  )
}

/** All of them together, or undefined when one is not known. */
const sumOf = (counts: readonly (number | undefined)[]): number | undefined =>
  counts.reduce<number | undefined>(
    (sum, count) =>
      sum === undefined || count === undefined ? undefined : sum + count,
    0
  )

/** These rules with what these are about closed for their party. */
const shut = (
  rules: GateAccessRules,
  pairs: readonly AccessPair[],
  carried: boolean
): GateAccessRules =>
  pairs.reduce((next, pair) => {
    const parts = partsOf(rules, pair.thing)
    if (parts === undefined) return next
    return parts.area !== undefined && pair.thing === areaThing(parts.area)
      ? stopArea(next, { party: pair.party, area: parts.area }, { carried })
      : closePair(
          next,
          pair,
          partiesOf(rules).find((one) => one.id === pair.party)?.reads === true
        )
  }, rules)

/** What to say when the two ends of a new line had one already. */
function joinedAlready(
  rules: GateAccessRules,
  pair: AccessPair,
  area: AccessArea
): string {
  const party = partiesOf(rules).find((one) => one.id === pair.party)
  const place = placeOf(rules, pair.thing, area)
  const name = nameOf(rules, pair.thing)
  if (party?.reads === false)
    return `${party.name} is joined to ${name} already.`
  const { see } = levelAt(rules, place, pair.party)
  return see === 0
    ? `${party?.name ?? pair.party} can’t get more from ${name} than the area gives.`
    : `${party?.name ?? pair.party} gets ${seeInWords(see, place.area)} from ${name} already.`
}
