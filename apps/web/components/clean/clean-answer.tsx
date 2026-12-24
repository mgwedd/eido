"use client"

import * as React from "react"
import type {
  GateCleanOpen,
  GateCleanPiece,
  GateCleanRestored,
  GateCleanShare,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@eido/ui/components/item"
import { Textarea } from "@eido/ui/components/textarea"
import { deleteSaved, problem, restoreAnswer } from "@/lib/clean/api"
import { dayOf, titleOf } from "@/lib/clean/text"

const WAIT_MS = 300

const WHY = {
  unknown: "Not from you: the other AI made it up",
  link: "Left alone: a real detail in a link would go to that site",
  gone: "That saved text is gone",
  figure: "New figure: it wasn’t in what you shared",
} as const satisfies Record<NonNullable<GateCleanPiece["why"]>, string>

function Piece({
  piece,
  onYes,
}: {
  piece: GateCleanPiece
  onYes: (piece: GateCleanPiece) => void
}) {
  switch (piece.kind) {
    case "text":
      return piece.text
    case "back":
      return (
        <mark className="rounded-md bg-primary/10 px-1 text-foreground">
          {piece.text}
        </mark>
      )
    case "ask":
      return (
        <button
          type="button"
          onClick={() => {
            onYes(piece)
          }}
          className="rounded-md border border-dashed border-foreground/50 px-1 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {piece.raw}: is it {piece.text}?
        </button>
      )
    case "left":
      return (
        <span
          title={piece.why === undefined ? undefined : WHY[piece.why]}
          className="underline decoration-destructive decoration-wavy underline-offset-4"
        >
          {piece.raw}
        </span>
      )
  }
}

/** The answer with the real details, as plain text. A question not answered stays as it came. */
export const plainAnswer = (pieces: readonly GateCleanPiece[]): string =>
  pieces
    .map((piece) => (piece.kind === "ask" ? piece.raw : piece.text))
    .join("")

function Notes({ restored }: { restored: GateCleanRestored }) {
  const now = new Date()
  const why = new Set(restored.pieces.flatMap(({ why }) => why ?? []))
  const lines = [
    ...restored.found.map(
      ({ back, savedAt, preview }) =>
        `${titleOf(preview, preview.length)}: ${
          savedAt === undefined
            ? "the text you have open"
            : `shared ${dayOf(savedAt, now)}`
        }, ${String(back)} put back`
    ),
    ...restored.gone.map(
      ({ savedAt, deletedAt }) =>
        `The text you shared ${dayOf(savedAt, now)} was deleted ${dayOf(deletedAt, now)}`
    ),
    ...[...why].filter((one) => one !== "gone").map((one) => WHY[one]),
  ]
  return (
    <ul className="flex flex-col gap-1 text-sm text-muted-foreground">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  )
}

/** Paste an answer; the stand-ins in it say which saved text it belongs to. */
export function CleanAnswer({
  open,
  shares,
  onShares,
}: {
  open: GateCleanOpen | undefined
  shares: readonly GateCleanShare[] | undefined
  onShares: (shares: GateCleanShare[]) => void
}) {
  const [answer, setAnswer] = React.useState("")
  const [picked, setPicked] = React.useState<string | undefined>(undefined)
  const [restored, setRestored] = React.useState<GateCleanRestored | undefined>(
    undefined
  )
  const [said, setSaid] = React.useState("")

  React.useEffect(() => {
    if (answer.trim() === "") return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      restoreAnswer(
        {
          text: answer,
          ...(picked === undefined ? {} : { picked }),
          ...(open === undefined ? {} : { open }),
        },
        controller.signal
      ).then(
        (outcome) => {
          if (controller.signal.aborted) return
          if (outcome.kind === "ok") {
            setRestored(outcome.value)
            setSaid("")
          } else setSaid(problem(outcome))
        },
        () => undefined
      )
    }, WAIT_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
    // A saved text that was deleted no longer comes back, so the list counts too.
  }, [answer, picked, open, shares])

  const now = new Date()
  const current = answer.trim() === "" ? undefined : restored
  const remove = async (letters: string) => {
    const outcome = await deleteSaved(letters)
    if (outcome.kind === "ok") onShares(outcome.value.shares)
    else setSaid(problem(outcome))
  }

  return (
    <div className="flex flex-col gap-4">
      <Textarea
        aria-label="Answer"
        placeholder="Paste the answer"
        value={answer}
        maxLength={40_000}
        className="max-h-60 min-h-24"
        onChange={(event) => {
          setAnswer(event.target.value)
          setPicked(undefined)
        }}
      />
      {current !== undefined && (
        <>
          <div
            data-slot="restored"
            className="max-h-96 overflow-y-auto text-base leading-7 break-words whitespace-pre-wrap md:text-sm md:leading-7"
          >
            {current.pieces.map((piece, index) => (
              <Piece
                key={index}
                piece={piece}
                onYes={({ raw, standIn }) => {
                  if (standIn !== undefined)
                    setAnswer((held) => held.replace(raw, () => standIn))
                }}
              />
            ))}
          </div>
          <Notes restored={current} />
          {current.found.length > 0 && (
            <Button
              className="self-start"
              onClick={() => {
                navigator.clipboard.writeText(plainAnswer(current.pieces)).then(
                  () => {
                    setSaid("Copied with your real details in it.")
                  },
                  () => {
                    setSaid("Your browser didn’t allow copying. Try again.")
                  }
                )
              }}
            >
              Copy the answer
            </Button>
          )}
        </>
      )}
      <p role="status" className="text-sm empty:hidden">
        {current?.pick === true ? "Which text was it? Pick it below." : said}
      </p>
      {shares !== undefined && shares.length > 0 && (
        <ul aria-label="Saved" className="flex flex-col gap-1">
          {shares.map((share) => (
            <li key={share.letters}>
              <Item size="sm">
                <ItemContent>
                  <ItemTitle>{titleOf(share.preview, share.count)}</ItemTitle>
                  <ItemDescription>
                    Shared {dayOf(share.savedAt, now)}, goes{" "}
                    {dayOf(share.expiresAt, now)}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  {current?.pick === true && (
                    <Button
                      size="sm"
                      onClick={() => {
                        setPicked(share.letters)
                      }}
                    >
                      This one
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Delete ${titleOf(share.preview, share.count)}`}
                    onClick={() => {
                      void remove(share.letters)
                    }}
                  >
                    Delete
                  </Button>
                </ItemActions>
              </Item>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
