"use client"

import * as React from "react"
import { ChevronRight, Plus, Search, ShieldAlert, Undo2 } from "lucide-react"

import {
  areaThing,
  groupThing,
  type AccessConfirm,
  type GateAccessGroup,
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
  noticeOf,
  type BarNotice,
} from "@/components/access/access-bar"
import type { TryAccess } from "@/components/access/access-bench"
import { AccessCarried } from "@/components/access/access-carried"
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
  AccessLine,
  AccessPanel,
} from "@/components/access/access-panel"
import { AccessPromises } from "@/components/access/access-promises"
import { AccessSuggestions } from "@/components/access/access-suggestions"
import { InfoTip } from "@/components/info-tip"
import { adviceFor } from "@/lib/access/advice"
import type { AccessSave } from "@/lib/access/api"
import {
  changesOf,
  changeWords,
  closePair,
  dialNameOf,
  drawLine,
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
  withSuggestion,
  type AccessPair,
} from "@/lib/access/draft"
import {
  fillBlank,
  placeRule,
  type Filled,
  type ShownPair,
} from "@/lib/access/sentence"
import { nextDraft, startDraft } from "@/lib/access/state"

type Side =
  | { kind: "pair" }
  | { kind: "guide" }
  /** `fills`: the blank of the sentence that what is added goes into. */
  | { kind: "group"; editing?: GateAccessGroup; fills?: "topic" | "who" }

const DONE: BarNotice = {
  role: "status",
  text: "Done. It took effect at once.",
}

const pairKey = ({ thing, party }: AccessPair) => `${thing} ${party}`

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
  /** The line to open on, for a card or a chat message about one. */
  start?: AccessPair
  onSave: (
    value: GateAccessValue,
    strength: AccessConfirm
  ) => Promise<AccessSave>
  /** Resolves with the rules in force, or undefined when it was not recorded. */
  onDecline: (id: string) => Promise<GateAccessView | undefined>
  onTry: TryAccess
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
  onSave,
  onDecline,
  onTry,
}: AccessEditorProps) {
  const compact = size === "card"
  const [{ view, draft, past }, dispatch] = React.useReducer(
    nextDraft,
    read,
    startDraft
  )
  const [selection, setSelection] = React.useState<AccessSelection>(() => {
    const pair = start ?? { thing: areaThing("email"), party: "claude" }
    return {
      ...pair,
      by: start === undefined ? "party" : "thing",
      area: placeOf(read.rules, pair.thing, "email").area,
    }
  })
  const [side, setSide] = React.useState<Side>({ kind: "pair" })
  const [query, setQuery] = React.useState("")
  const [listed, setListed] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<BarNotice | null>(null)
  /** The draft the gate said opens something. It stays with the passkey until it changes. */
  const [refused, setRefused] = React.useState<typeof draft | null>(null)
  /** Recommendations already made: each is said once, when its line is drawn. */
  const [advised, setAdvised] = React.useState<ReadonlySet<string>>(new Set())
  const [advice, setAdvice] = React.useState<{
    pair: string
    text: string
  } | null>(null)
  const root = React.useRef<HTMLDivElement>(null)
  const find = React.useRef<HTMLInputElement>(null)

  const saved = view.rules
  const parties = React.useMemo(() => partiesOf(saved, draft), [saved, draft])
  // A group can be gone after an undo; its line then shows on the area it was looked at in.
  const thing =
    partsOf(draft, selection.thing) === undefined
      ? areaThing(selection.area)
      : selection.thing
  const shown = { ...selection, thing }
  const party = parties.find((one) => one.id === selection.party) ?? parties[0]
  // With hundreds of rules this takes longer than a frame, so a drag moves the dial first.
  const settled = React.useDeferredValue(draft)
  const changes = React.useMemo(
    () => changesOf(saved, settled),
    [saved, settled]
  )
  const edited = !sameRules(saved, draft)
  const pending = edited || !view.verified
  const strengthOf = (found: typeof changes): AccessConfirm =>
    refused === draft ? "passkey" : saveStrength(view, found)
  const strength = strengthOf(changes)

  // Read again since: what the gate says now is in force, whatever is on screen.
  const [seen, setSeen] = React.useState(read)
  if (read !== seen) {
    setSeen(read)
    if (read.hash !== view.hash)
      dispatch({ type: "adopt", view: read, keep: edited })
  }

  function edit(rules: typeof draft, hold?: string, pair: AccessPair = shown) {
    setNotice(null)
    dispatch({
      type: "edit",
      rules,
      ...(hold === undefined ? {} : { hold }),
    })
    const key = pairKey(pair)
    // Only a line the owner is drawing now, and only once for it.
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
    if (pairKey(next) !== pairKey(shown)) setAdvice(null)
  }

  /** Shows one line, from the list, the dial or a suggestion. */
  function open(pair: AccessPair) {
    select({ ...pair, by: "thing", area: shown.area })
    setSide({ kind: "pair" })
    setListed(false)
    setQuery("")
  }

  /** Shows the rule somewhere else, with the draft that puts it there. */
  function show(
    placed: { rules: typeof draft; at: ShownPair } | undefined,
    by: AccessSelection["by"] = "thing"
  ) {
    if (placed === undefined) return
    edit(placed.rules, undefined, placed.at)
    setSelection({ ...placed.at, by })
  }

  const fill = (filled: Filled) =>
    show(fillBlank(draft, shown, filled), shown.by)

  async function save() {
    setBusy(true)
    setNotice(null)
    // The button can be pressed before what changed is worked out again.
    const asked =
      settled === draft ? strength : strengthOf(changesOf(saved, draft))
    const outcome = await onSave({ rules: draft, replaces: view.hash }, asked)
    setBusy(false)
    if (outcome.status === "saved") {
      dispatch({ type: "adopt", view: outcome.view, keep: false })
      setAdvice(null)
      setAdvised(new Set())
      setNotice(
        asked === "passkey" ? { role: "status", text: "Opened." } : DONE
      )
      return
    }
    if (outcome.status === "stale")
      dispatch({ type: "adopt", view: outcome.view, keep: true })
    if (outcome.status === "opens") setRefused(draft)
    setNotice(noticeOf(outcome))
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

  if (party === undefined) return null
  const common = {
    saved,
    draft,
    selection: shown,
    party,
    parties,
    advice: advice?.pair === pairKey(shown) ? advice.text : null,
    onEdit: edit,
    onRelease: () => dispatch({ type: "release" }),
    onSelect: select,
    onFill: fill,
    onAdd: (fills: "topic" | "who") => setSide({ kind: "group", fills }),
    onTry,
  }
  const listOpen = listed || query.trim() !== ""

  return (
    <div ref={root} className="@container/access flex flex-col bg-background">
      {view.verified ? null : (
        <Alert variant="destructive" className="m-4 w-auto">
          <ShieldAlert aria-hidden />
          <AlertDescription>
            Eido could not check these rules, so nothing leaves your Mac and it
            asks before every step. Sign them again to put them back in force.
          </AlertDescription>
        </Alert>
      )}
      <AccessSuggestions
        suggestions={compact ? view.suggestions.slice(0, 1) : view.suggestions}
        onApply={apply}
        onDecline={decline}
      />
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
                const first = findThings(draft, query)[0]?.things[0]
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
              }}
            >
              <Undo2 aria-hidden />
              Undo
            </Button>
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => setSide({ kind: "guide" })}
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
      />
      {view.verified &&
      ((view.carried ?? []).length > 0 || (!view.chosen && !compact)) ? (
        <div className="flex flex-col border-b px-4 pb-1 @2xl/access:px-6">
          {compact ? null : (
            <p className="flex min-h-11 items-center gap-1 text-sm text-muted-foreground">
              Your earlier settings
              <InfoTip label="About your earlier settings">
                These rules match what you had set before, and open nothing new.
              </InfoTip>
            </p>
          )}
          <AccessCarried
            view={view}
            ends="This goes on until you end it or sign rules here."
            onSave={onSave}
            onEnded={(next) => {
              dispatch({ type: "adopt", view: next, keep: edited })
              setNotice(DONE)
            }}
            onStale={(next) =>
              dispatch({ type: "adopt", view: next, keep: true })
            }
          />
        </div>
      ) : null}
      <div
        className={
          compact
            ? undefined
            : "grid @4xl/access:grid-cols-[minmax(0,1fr)_23rem]"
        }
      >
        <div className="relative">
          <AccessGraph
            saved={saved}
            draft={draft}
            parties={parties}
            selection={shown}
            room={compact ? 1 : 5}
            compact={compact}
            onSelect={(pick) => {
              setSide({ kind: "pair" })
              select({ ...shown, ...pick })
            }}
            onConnect={(pair) => {
              setSide({ kind: "pair" })
              select({ ...pair, by: "thing", area: shown.area })
              edit(drawLine(draft, pair, shown.area), undefined, pair)
            }}
            onClosePair={(pair) => {
              const reads =
                parties.find((one) => one.id === pair.party)?.reads === true
              select({ ...shown, ...pair })
              edit(closePair(draft, pair, reads), undefined, pair)
            }}
            onMore={() => {
              setListed(true)
              if (compact) onOpenFull?.()
              else find.current?.focus()
            }}
          />
          {listOpen && !compact ? (
            <AccessGroupList
              rules={draft}
              query={query}
              area={shown.area}
              party={party}
              onPick={(picked) => {
                open({ thing: picked, party: party.id })
                find.current?.focus()
              }}
              onClose={() => {
                setListed(false)
                setQuery("")
                find.current?.focus()
              }}
            />
          ) : null}
        </div>
        <div
          role="region"
          aria-label="Selected line"
          className={cn(
            "flex flex-col border-t px-4",
            compact
              ? "gap-2 py-3"
              : "gap-4 py-4 @4xl/access:border-t-0 @4xl/access:border-l @4xl/access:px-5"
          )}
        >
          {compact && side.kind !== "group" ? (
            <AccessLine {...common} />
          ) : side.kind === "guide" ? (
            <AccessGuide
              {...common}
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
                if (review)
                  root.current
                    ?.querySelector<HTMLElement>("[data-strength]")
                    ?.focus()
              }}
            />
          ) : side.kind === "group" ? (
            <AccessGroupForm
              key={side.editing?.id ?? "new"}
              rules={draft}
              area={shown.area}
              {...(side.fills === undefined ? {} : { fills: side.fills })}
              {...(side.editing === undefined ? {} : { editing: side.editing })}
              onSave={(group) => {
                const pair = {
                  thing: groupThing(group.id),
                  party: party.id,
                }
                const rules = saveGroup(draft, group)
                setSide({ kind: "pair" })
                const filled =
                  side.fills === undefined
                    ? undefined
                    : fillBlank(rules, shown, {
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
              }}
              onCancel={() => setSide({ kind: "pair" })}
            />
          ) : (
            <AccessPanel
              {...common}
              onChangeGroup={(group) =>
                setSide({ kind: "group", editing: group })
              }
              onRemoveGroup={(group) => edit(removeGroup(draft, group.id))}
            />
          )}
        </div>
      </div>
      {compact ? (
        <Button
          variant="ghost"
          className="mx-1.5 mb-1 min-h-11 self-start text-muted-foreground"
          onClick={onOpenFull}
        >
          All controls, people and topics
          <ChevronRight aria-hidden />
        </Button>
      ) : (
        <AccessPromises />
      )}
      <AccessBar
        words={
          !pending
            ? []
            : edited
              ? changeWords(saved, draft, changes)
              : [`${dialNameOf(draft)}, as shown.`]
        }
        strength={strength}
        action={
          strength === "passkey"
            ? edited
              ? "Open"
              : "Sign"
            : changes.length > 0
              ? "Close now"
              : "Save"
        }
        busy={busy}
        notice={notice}
        onSave={save}
        {...(edited
          ? {
              onDiscard: () => {
                setNotice(null)
                dispatch({ type: "discard" })
              },
            }
          : {})}
      />
      <p role="status" className="sr-only">
        {`${nameOf(draft, thing)} to ${party.name}`}
      </p>
    </div>
  )
}
