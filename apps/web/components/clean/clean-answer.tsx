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
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@eido/ui/components/tooltip"
import { NOTHING, ToldLine, type Told } from "@/components/clean/clean-told"
import { deleteSaved, problem, restoreAnswer } from "@/lib/clean/api"
import { dayOf, titleOf } from "@/lib/clean/text"

const WAIT_MS = 300

const WHY = {
  unknown: "The other AI made this up.",
  link: "A real detail in a link would go to whoever owns it.",
  gone: "That saved text was deleted.",
  figure: "This figure wasn’t in what you shared.",
  other: "This names another text you saved.",
} as const satisfies Record<NonNullable<GateCleanPiece["why"]>, string>

/** A stand-in that stayed, with the reason in a tooltip. A tap opens it too, for touch screens. */
function LeftPiece({ piece }: { piece: GateCleanPiece }) {
  const [open, setOpen] = React.useState(false)
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger
        onClick={() => {
          setOpen((value) => !value)
        }}
        className="rounded-md text-left underline decoration-destructive decoration-wavy underline-offset-4 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        {piece.raw}
      </TooltipTrigger>
      <TooltipContent>
        {piece.why === undefined ? piece.raw : WHY[piece.why]}
      </TooltipContent>
    </Tooltip>
  )
}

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
      return <LeftPiece piece={piece} />
  }
}

/** The answer with the real details, as plain text. A question not answered stays as it came. */
export const plainAnswer = (pieces: readonly GateCleanPiece[]): string =>
  pieces
    .map((piece) => (piece.kind === "ask" ? piece.raw : piece.text))
    .join("")

function Notes({ restored }: { restored: GateCleanRestored }) {
  const now = new Date()
  const left = restored.pieces.filter(({ kind }) => kind === "left").length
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
    ...(left === 0 ? [] : [`${String(left)} left as they came`]),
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
  const [also, setAlso] = React.useState<readonly string[]>([])
  // Kept with the answer it is for: an older one is never shown or copied under a newer answer.
  const [restored, setRestored] = React.useState<
    { answer: string; value: GateCleanRestored } | undefined
  >(undefined)
  const [told, setTold] = React.useState<Told>(NOTHING)

  React.useEffect(() => {
    if (answer.trim() === "") return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      restoreAnswer(
        {
          text: answer,
          ...(picked === undefined ? {} : { picked }),
          ...(also.length === 0 ? {} : { also: [...also] }),
          ...(open === undefined ? {} : { open }),
        },
        controller.signal
      ).then(
        (outcome) => {
          if (controller.signal.aborted) return
          if (outcome.kind === "ok") {
            setRestored({ answer, value: outcome.value })
            setTold(NOTHING)
          } else setTold({ text: problem(outcome), failed: true })
        },
        () => undefined
      )
    }, WAIT_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
    // A saved text that was deleted no longer comes back, so the list counts too.
  }, [answer, picked, also, open, shares])

  const now = new Date()
  const current = restored?.answer === answer ? restored.value : undefined
  const remove = async (letters: string) => {
    const outcome = await deleteSaved(letters)
    if (outcome.kind === "ok") onShares(outcome.value.shares)
    else setTold({ text: problem(outcome), failed: true })
  }

  return (
    <div className="flex flex-col gap-4">
      <Textarea
        aria-label="Answer"
        autoComplete="off"
        spellCheck={false}
        placeholder="Paste the answer"
        value={answer}
        maxLength={40_000}
        className="max-h-60 min-h-24"
        onChange={(event) => {
          setAnswer(event.target.value)
          setPicked(undefined)
          setAlso([])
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
                onYes={({ standIn }) => {
                  setAnswer(
                    current.pieces
                      .map(({ raw }, i) => (i === index ? standIn : raw))
                      .join("")
                  )
                }}
              />
            ))}
          </div>
          <Notes restored={current} />
          {current.others.map((share) => (
            <Button
              key={share.letters}
              variant="outline"
              className="h-auto self-start text-left whitespace-normal"
              onClick={() => {
                setAlso((held) => [...held, share.letters])
              }}
            >
              Put back {titleOf(share.preview, share.count)} too, shared{" "}
              {dayOf(share.savedAt, now)}
            </Button>
          ))}
          {current.found.length > 0 && (
            <Button
              className="self-start"
              onClick={() => {
                navigator.clipboard.writeText(plainAnswer(current.pieces)).then(
                  () => {
                    setTold({ text: "Copied with your real details in it." })
                  },
                  () => {
                    setTold({
                      text: "Your browser didn’t allow copying. Try again.",
                      failed: true,
                    })
                  }
                )
              }}
            >
              Copy the answer
            </Button>
          )}
        </>
      )}
      <ToldLine
        told={
          current?.pick === true && told.failed !== true
            ? { text: "Which text was it? Pick it below." }
            : told
        }
      />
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
