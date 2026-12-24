"use client"

import * as React from "react"
import { Plus, Search, ShieldAlert, Undo2 } from "lucide-react"

import {
  areaThing,
  dialName,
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
import { AccessBar, type BarNotice } from "@/components/access/access-bar"
import type { TryAccess } from "@/components/access/access-bench"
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
import { AccessGuide, AccessPanel } from "@/components/access/access-panel"
import { AccessPromises } from "@/components/access/access-promises"
import { AccessSuggestions } from "@/components/access/access-suggestions"
import { adviceFor } from "@/lib/access/advice"
import type { AccessSave } from "@/lib/access/api"
import {
  changesOf,
  changeWords,
  closePair,
  drawLine,
  groupOf,
  levelAt,
  lineOf,
  nameOf,
  partiesOf,
  placeOf,
  removeGroup,
  sameRules,
  saveGroup,
  saveStrength,
  withSuggestion,
  type AccessPair,
} from "@/lib/access/draft"
import { nextDraft, startDraft } from "@/lib/access/state"

type Side =
  | { kind: "pair" }
  | { kind: "guide" }
  | { kind: "group"; editing?: GateAccessGroup }

const pairKey = ({ thing, party }: AccessPair) => `${thing} ${party}`

/** What the bar says once saving came to something other than new rules in force. */
function noticeOf(
  outcome: Exclude<AccessSave, { status: "saved" }>
): BarNotice {
  switch (outcome.status) {
    case "stale":
      return {
        role: "alert",
        text: "The rules changed somewhere else. This is what your draft does to them now.",
      }
    case "opens":
      return {
        role: "alert",
        text: "This opens something after all, so it needs your passkey. Nothing changed.",
      }
    case "cancelled":
      return { role: "status", text: "Cancelled. Nothing changed." }
    case "expired":
      return { role: "alert", text: "Your session ended. Sign in again." }
    case "failed":
      return { role: "alert", text: outcome.message }
  }
}

export type AccessEditorProps = {
  /** The rules in force when the editor opens. After that it keeps what the gate answers. */
  initial: GateAccessView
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
 * Who gets what (ADR 0023): the one editor for the access rules. It reads and saves nothing by
 * itself, so the same component fits a page, a dialog and a chat message. Everything it says about
 * access comes from the shared rules the gate and core enforce.
 */
export function AccessEditor({
  initial,
  start,
  onSave,
  onDecline,
  onTry,
}: AccessEditorProps) {
  const [{ view, draft, past }, dispatch] = React.useReducer(
    nextDraft,
    initial,
    startDraft
  )
  const [selection, setSelection] = React.useState<AccessSelection>(() => {
    const pair = start ?? { thing: areaThing("email"), party: "claude" }
    return {
      ...pair,
      by: start === undefined ? "party" : "thing",
      area: placeOf(initial.rules, pair.thing, "email").area,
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
  const parties = partiesOf(saved, draft)
  // A group can be gone after an undo; its line then shows on the area it was looked at in.
  const thing =
    selection.thing.startsWith("group:") &&
    groupOf(draft, selection.thing) === undefined
      ? areaThing(selection.area)
      : selection.thing
  const shown = { ...selection, thing }
  const party = parties.find((one) => one.id === selection.party) ?? parties[0]
  const changes = React.useMemo(() => changesOf(saved, draft), [saved, draft])
  const edited = !sameRules(saved, draft)
  const pending = edited || !view.verified
  const strength: AccessConfirm =
    refused === draft ? "passkey" : saveStrength(view, changes)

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
    const to = partiesOf(rules).find((one) => one.id === pair.party)
    if (to === undefined) return
    const group = groupOf(rules, pair.thing)
    const text = adviceFor(
      { thing: pair.thing, ...(group === undefined ? {} : { group }) },
      to,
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

  async function save() {
    setBusy(true)
    setNotice(null)
    const outcome = await onSave(
      { rules: draft, replaces: view.hash },
      strength
    )
    setBusy(false)
    if (outcome.status === "saved") {
      dispatch({ type: "adopt", view: outcome.view, keep: false })
      setAdvice(null)
      setAdvised(new Set())
      setNotice({
        role: "status",
        text:
          strength === "passkey"
            ? "Opened with your passkey. It’s in force."
            : "Done. It took effect at once.",
      })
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
    advice: advice?.pair === pairKey(shown) ? advice.text : null,
    onEdit: edit,
    onRelease: () => dispatch({ type: "release" }),
    onSelect: select,
    onTry,
  }
  const listOpen = listed || query.trim() !== ""

  return (
    <div
      ref={root}
      className="@container/access flex flex-col rounded-xl border bg-background"
    >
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
        suggestions={view.suggestions}
        onApply={apply}
        onDecline={decline}
      />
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
      <AccessDial
        saved={saved}
        draft={draft}
        onEdit={edit}
        onRelease={common.onRelease}
        onSelect={open}
      />
      {view.verified && !view.chosen ? (
        <p className="border-b px-4 py-2.5 text-sm text-muted-foreground @2xl/access:px-6">
          These match your earlier settings and open nothing new.
        </p>
      ) : null}
      <div className="grid @4xl/access:grid-cols-[minmax(0,1fr)_23rem]">
        <div className="relative">
          <AccessGraph
            saved={saved}
            draft={draft}
            parties={parties}
            selection={shown}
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
              find.current?.focus()
            }}
          />
          {listOpen ? (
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
          className="flex flex-col gap-4 border-t px-4 py-4 @4xl/access:border-t-0 @4xl/access:border-l @4xl/access:px-5"
        >
          {side.kind === "guide" ? (
            <AccessGuide
              {...common}
              parties={parties}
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
              {...(side.editing === undefined ? {} : { editing: side.editing })}
              onSave={(group) => {
                const pair = {
                  thing: groupThing(group.id),
                  party: party.id,
                }
                const rules = saveGroup(draft, group)
                edit(rules, undefined, pair)
                setSelection({
                  ...pair,
                  by: "thing",
                  area: placeOf(rules, pair.thing, shown.area).area,
                })
                setSide({ kind: "pair" })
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
      <AccessPromises />
      <AccessBar
        words={
          !pending
            ? []
            : edited
              ? changeWords(saved, draft, changes)
              : [`${dialName(draft.dial)}, as shown.`]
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
