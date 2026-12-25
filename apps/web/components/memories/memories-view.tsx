"use client"

import * as React from "react"
import Link from "next/link"
import { Pencil, Trash2, Undo2 } from "lucide-react"
import { Button } from "@eido/ui/components/button"
import { Field, FieldError, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import { Textarea } from "@eido/ui/components/textarea"
import { InfoTip } from "@/components/info-tip"
import { ReadProblem } from "@/components/day-section"
import { ListNote, LoadingRows, OpenButton } from "@/components/list-parts"
import { RuleLink } from "@/components/memories/rule-link"
import { useUnsavedWork, type ThingSize } from "@/components/things/context"
import { ThingRow, ThingRows } from "@/components/things/marks"
import { ProblemLine } from "@/components/trace-lines"
import { useNow } from "@/hooks/use-now"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import {
  addMemory,
  changeMemory,
  deleteMemory,
  loadMemories,
  MEMORY_LENGTH,
  memoryDate,
  rowId,
  withHoles,
  type Hole,
  type MemoriesLoad,
  type Memory,
  type MemoryWrite,
} from "@/lib/memories"
import { thingHref } from "@/lib/things"

const CARD_ROWS = 5

const iconButton =
  "size-11 rounded-full text-muted-foreground hover:text-foreground aria-disabled:opacity-50"

const fullText = (most: number) =>
  `eido keeps ${String(most)} at most. Delete one to make room.`

/** Why words were not kept, for beside the field or the button that sent them. */
function problemOf(
  result: Exclude<MemoryWrite, { status: "saved" }>,
  most: number
): string {
  switch (result.status) {
    case "invalid":
      return result.message ?? "eido can’t keep these words."
    case "full":
      return fullText(most)
    default:
      return "Not saved. Try again."
  }
}

/** For a memory that got other words since it was drawn, which are on screen by now. */
const OTHER_WORDS =
  "It changed since, so nothing was done. This is how it is now."

/** Whether the keyboard is in `element`, so that what takes its place gets it. */
const holdsFocus = (element: HTMLElement | null): boolean =>
  element?.contains(document.activeElement) === true

/** The one input for new words. */
function AddMemory({
  most,
  full,
  onAdd,
}: {
  most: number
  full: boolean
  /** Resolves to what went wrong, or null once the words are kept. */
  onAdd: (text: string) => Promise<string | null>
}) {
  const id = React.useId()
  const [text, setText] = React.useState("")
  useUnsavedWork(text.trim() !== "")
  const [busy, setBusy] = React.useState(false)
  const [problem, setProblem] = React.useState<string | null>(null)

  async function add() {
    if (busy || text.trim() === "") return
    setBusy(true)
    setProblem(null)
    const wrong = await onAdd(text)
    setBusy(false)
    setProblem(wrong)
    if (wrong === null) setText("")
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        void add()
      }}
    >
      <Field data-invalid={problem !== null || undefined}>
        <div className="flex items-center gap-1.5">
          <FieldLabel htmlFor={id}>Add something eido should know</FieldLabel>
          <InfoTip label="What memories do">
            They shape eido’s answers and stay on this Mac unless you let
            someone read them; drafts use only how you like to write and when to
            meet. They never give permission for anything.
          </InfoTip>
        </div>
        {full ? (
          <p role="status" className="text-sm text-muted-foreground">
            {fullText(most)}
          </p>
        ) : (
          <div className="flex gap-2">
            <Input
              id={id}
              value={text}
              maxLength={MEMORY_LENGTH}
              // Not off while it saves: that would drop the keyboard.
              readOnly={busy}
              autoComplete="off"
              enterKeyHint="done"
              className="h-11"
              aria-invalid={problem !== null || undefined}
              aria-describedby={problem === null ? undefined : `${id}-problem`}
              onChange={(event) => {
                setText(event.target.value)
                setProblem(null)
              }}
            />
            <Button
              type="submit"
              variant="outline"
              className="min-h-11 aria-disabled:opacity-50"
              disabled={busy || text.trim() === ""}
              focusableWhenDisabled
            >
              Add
            </Button>
          </div>
        )}
        {problem === null || full ? null : (
          <FieldError id={`${id}-problem`}>{problem}</FieldError>
        )}
      </Field>
    </form>
  )
}

/** A memory's words, being changed where they stand. */
function EditMemory({
  memory,
  onSave,
  onCancel,
}: {
  memory: Memory
  /** Resolves to what went wrong; nothing once this editor is gone. */
  onSave: (text: string) => Promise<string | null>
  onCancel: () => void
}) {
  const id = React.useId()
  const [text, setText] = React.useState(memory.text)
  useUnsavedWork(text.trim() !== memory.text)
  const [busy, setBusy] = React.useState(false)
  const [problem, setProblem] = React.useState<string | null>(null)
  const field = React.useRef<HTMLTextAreaElement>(null)
  React.useEffect(() => {
    const { current } = field
    current?.focus()
    current?.setSelectionRange(current.value.length, current.value.length)
  }, [])

  async function save() {
    if (busy || text.trim() === "") return
    if (text.trim() === memory.text) return onCancel()
    setBusy(true)
    setProblem(null)
    const wrong = await onSave(text)
    setBusy(false)
    setProblem(wrong)
  }

  return (
    <form
      className="flex flex-col gap-2 py-2"
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return
        // Out of the editor, before Escape means closing the full size.
        event.preventDefault()
        event.stopPropagation()
        if (!busy) onCancel()
      }}
    >
      <Field data-invalid={problem !== null || undefined}>
        <FieldLabel htmlFor={id} className="sr-only">
          Memory
        </FieldLabel>
        <Textarea
          id={id}
          ref={field}
          value={text}
          maxLength={MEMORY_LENGTH}
          readOnly={busy}
          autoComplete="off"
          aria-invalid={problem !== null || undefined}
          aria-describedby={problem === null ? undefined : `${id}-problem`}
          onChange={(event) => {
            setText(event.target.value)
            setProblem(null)
          }}
          onKeyDown={(event) => {
            // One thing in a few words: Enter keeps it, as in the question box.
            if (
              event.key !== "Enter" ||
              event.shiftKey ||
              event.nativeEvent.isComposing
            )
              return
            event.preventDefault()
            event.currentTarget.form?.requestSubmit()
          }}
        />
        {problem === null ? null : (
          <FieldError id={`${id}-problem`}>{problem}</FieldError>
        )}
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          className="min-h-11 aria-disabled:opacity-50"
          disabled={busy || text.trim() === ""}
          focusableWhenDisabled
        >
          {busy ? "Saving…" : "Save"}
        </Button>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </form>
  )
}

function MemoryRow({
  memory,
  now,
  editButton,
  onEdit,
  onDelete,
}: {
  memory: Memory
  now: Date
  editButton: React.Ref<HTMLButtonElement>
  onEdit: () => void
  /** Resolves to why it is still there; nothing once this row is gone. */
  onDelete: () => Promise<string | null>
}) {
  const [busy, setBusy] = React.useState(false)
  const [problem, setProblem] = React.useState<string | null>(null)
  async function remove() {
    if (busy) return
    setBusy(true)
    setProblem(null)
    const wrong = await onDelete()
    setBusy(false)
    setProblem(wrong)
  }
  return (
    <ThingRow
      title={
        <span className="font-normal [overflow-wrap:anywhere]">
          {memory.text}
        </span>
      }
      detail={
        <>
          <span>{memoryDate(memory, now)}</span>
          {memory.suggestsRule ? (
            <span className="block">
              A memory can’t change who sees or does what.{" "}
              <RuleLink className="-my-3" />
            </span>
          ) : null}
          {problem === null ? null : <ProblemLine>{problem}</ProblemLine>}
        </>
      }
    >
      <span className="-mr-3 flex shrink-0">
        <Button
          ref={editButton}
          variant="ghost"
          className={iconButton}
          aria-label={`Edit: ${memory.text}`}
          disabled={busy}
          focusableWhenDisabled
          onClick={onEdit}
        >
          <Pencil aria-hidden />
        </Button>
        <Button
          variant="ghost"
          className={iconButton}
          aria-label={`Delete: ${memory.text}`}
          disabled={busy}
          focusableWhenDisabled
          onClick={() => void remove()}
        >
          <Trash2 aria-hidden />
        </Button>
      </span>
    </ThingRow>
  )
}

/** Where a memory was. Its words are in this card alone, and go with it. */
function HoleRow({
  hole: { text, elsewhere },
  button,
  onBack,
}: {
  hole: Hole
  button: React.Ref<HTMLButtonElement>
  /** Resolves to what went wrong; nothing once this row is gone. */
  onBack: () => Promise<string | null>
}) {
  const [busy, setBusy] = React.useState(false)
  const [problem, setProblem] = React.useState<string | null>(null)
  const label = elsewhere ? "Add it back" : "Undo"
  async function back() {
    if (busy) return
    setBusy(true)
    setProblem(null)
    const wrong = await onBack()
    setBusy(false)
    setProblem(wrong)
  }
  return (
    <div className="py-1.5 text-sm">
      <div className="flex min-h-11 flex-wrap items-center gap-x-2 text-muted-foreground">
        {elsewhere ? "Already deleted." : "Deleted."}
        <Button
          ref={button}
          variant="ghost"
          className="min-h-11 text-foreground aria-disabled:opacity-50"
          aria-label={`${label}: ${text}`}
          disabled={busy}
          focusableWhenDisabled
          onClick={() => void back()}
        >
          <Undo2 aria-hidden />
          {label}
        </Button>
      </div>
      {problem === null ? null : <ProblemLine>{problem}</ProblemLine>}
    </div>
  )
}

type Load = MemoriesLoad | { status: "loading" }

/** What the owner told eido to remember, newest first: read it, change it, delete it, add to it. */
export function MemoriesView({ size = "full" }: { size?: ThingSize }) {
  const now = useNow()
  const [load, setLoad] = React.useState<Load>({ status: "loading" })
  const [holes, setHoles] = React.useState<readonly Hole[]>([])
  const [editing, setEditing] = React.useState<ReadonlySet<string>>(new Set())
  /** What a screen reader hears of what was just done. */
  const [said, setSaid] = React.useState("")
  const [attempt, setAttempt] = React.useState(0)
  // Not while words are being changed: a list read then could take their row away.
  const paused = editing.size > 0
  React.useEffect(() => {
    if (paused) return
    const controller = new AbortController()
    void loadMemories(controller.signal).then((next) => {
      if (controller.signal.aborted) return
      setLoad((current) =>
        next.status === "failed" && current.status === "ready" ? current : next
      )
    })
    return () => controller.abort()
  }, [attempt, paused])
  /** Reads again behind what is shown; a read from before is dropped. */
  const refresh = () => setAttempt((count) => count + 1)
  useRefreshOnReturn(refresh)
  useSettingsChanged(refresh)

  const list = React.useRef<HTMLDivElement>(null)
  /** The row whose first button takes the keyboard once it is drawn. */
  const wanted = React.useRef<string>(undefined)
  const takesFocus = (id: string) => (button: HTMLButtonElement | null) => {
    if (button === null || wanted.current !== id) return
    wanted.current = undefined
    button.focus()
  }

  if (load.status === "loading")
    return <LoadingRows label="Loading memories…" rows={3} />
  if (load.status === "forbidden")
    return <ListNote>Memories are only for the person eido works for.</ListNote>
  if (load.status === "failed")
    return (
      <ReadProblem
        text="Couldn’t load memories."
        onRetry={() => {
          setLoad({ status: "loading" })
          refresh()
        }}
      />
    )

  const { memories, most } = load.list
  const rows = withHoles(memories, holes)
  // A row with words being changed stays, wherever a newer one pushes it.
  const shown = rows.filter(
    (row, index) =>
      size === "full" || index < CARD_ROWS || editing.has(rowId(row))
  )
  const hidden = rows.length - shown.length

  const change = (edit: (current: readonly Memory[]) => readonly Memory[]) =>
    setLoad((current) =>
      current.status === "ready"
        ? {
            status: "ready",
            list: {
              ...current.list,
              memories: [...edit(current.list.memories)],
            },
          }
        : current
    )
  const setEditor = (id: string, open: boolean) =>
    setEditing((current) => {
      const next = new Set(current)
      if (open) next.add(id)
      else next.delete(id)
      return next
    })
  const closeEditor = (id: string) => {
    if (holdsFocus(list.current)) wanted.current = id
    setEditor(id, false)
  }
  /** Leaves a hole where the row stands, with the words that would fill it. */
  const leaveHole = (id: string, text: string, elsewhere: boolean) => {
    if (holdsFocus(list.current)) wanted.current = id
    const at = rows.findIndex((row) => rowId(row) === id)
    const under = rows.slice(at + 1).map(rowId)
    setHoles((current) => [...current, { id, text, elsewhere, under }])
    change((current) => current.filter((memory) => memory.id !== id))
    setSaid(elsewhere ? "Already deleted." : "Deleted.")
    refresh()
  }

  /** Keeps new words, or puts those of a hole back. Resolves to what went wrong. */
  async function keep(text: string, hole?: Hole): Promise<string | null> {
    setSaid("Saving…")
    const result = await addMemory(text)
    if (result.status !== "saved") {
      setSaid("")
      return problemOf(result, most)
    }
    const { memory } = result
    const known = memories.some(({ id }) => id === memory.id)
    setSaid(known ? "eido knows this already." : "Saved.")
    if (hole !== undefined) {
      if (holdsFocus(list.current)) wanted.current = memory.id
      setHoles((current) => current.filter(({ id }) => id !== hole.id))
    }
    // The same words again give back the memory that has them, which stays where it is.
    change((current) =>
      current.some(({ id }) => id === memory.id)
        ? current
        : [memory, ...current]
    )
    refresh()
    return null
  }

  /**
   * Draws a memory that got other words as it is now, and resolves to those, to null when it is
   * gone by now, or to nothing when the list could not be read.
   */
  async function redraw(id: string): Promise<string | null | undefined> {
    const next = await loadMemories()
    if (next.status !== "ready") return undefined
    const now = next.list.memories.find((memory) => memory.id === id)
    if (now !== undefined)
      change((current) =>
        current.map((memory) => (memory.id === id ? now : memory))
      )
    return now?.text ?? null
  }

  async function save(old: Memory, text: string): Promise<string | null> {
    const { id } = old
    setSaid("Saving…")
    const result = await changeMemory(old, text)
    const now = result.status === "changed" ? await redraw(id) : undefined
    if (typeof now === "string") {
      setSaid("")
      return `It changed since, to “${now}”. Save again to replace that.`
    }
    if (result.status === "gone" || now === null) {
      leaveHole(id, text.trim(), true)
      setEditor(id, false)
      return null
    }
    if (result.status !== "saved") {
      setSaid("")
      return problemOf(result, most)
    }
    change((current) =>
      current.map((memory) => (memory.id === id ? result.memory : memory))
    )
    setSaid("Saved.")
    closeEditor(id)
    refresh()
    return null
  }

  async function remove(memory: Memory): Promise<string | null> {
    const result = await deleteMemory(memory)
    const now = result === "changed" ? await redraw(memory.id) : undefined
    if (typeof now === "string") return OTHER_WORDS
    if (result === "failed" || (result === "changed" && now === undefined))
      return "Not deleted. Try again."
    leaveHole(memory.id, memory.text, result !== "deleted")
    return null
  }

  return (
    <div className="flex flex-col gap-3">
      <AddMemory
        most={most}
        full={memories.length >= most}
        onAdd={(text) => keep(text)}
      />
      <div ref={list}>
        {rows.length === 0 ? (
          <ListNote>
            Nothing yet. Tell eido in the chat, or add something here.
          </ListNote>
        ) : (
          <ThingRows aria-label="Memories">
            {shown.map((row) => {
              const id = rowId(row)
              return (
                <li key={id}>
                  {"hole" in row ? (
                    <HoleRow
                      hole={row.hole}
                      button={takesFocus(id)}
                      onBack={() => keep(row.hole.text, row.hole)}
                    />
                  ) : editing.has(id) ? (
                    <EditMemory
                      memory={row.memory}
                      onSave={(text) => save(row.memory, text)}
                      onCancel={() => closeEditor(id)}
                    />
                  ) : (
                    <MemoryRow
                      memory={row.memory}
                      now={now}
                      editButton={takesFocus(id)}
                      onEdit={() => setEditor(id, true)}
                      onDelete={() => remove(row.memory)}
                    />
                  )}
                </li>
              )
            })}
          </ThingRows>
        )}
      </div>
      <div className="-mb-1 flex flex-wrap items-center justify-between gap-x-3 text-sm text-muted-foreground">
        <Link
          href={thingHref("access", { thing: "area:memories" })}
          className="inline-flex min-h-11 items-center underline underline-offset-4"
        >
          Who can read these
        </Link>
        {hidden > 0 ? (
          <span className="-mr-3">
            <OpenButton kind="memories">{hidden} more</OpenButton>
          </span>
        ) : null}
      </div>
      <p role="status" className="sr-only">
        {said}
      </p>
    </div>
  )
}
