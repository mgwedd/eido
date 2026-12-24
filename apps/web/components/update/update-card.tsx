"use client"

import * as React from "react"

import {
  blockedProblem,
  lastUpdateProblem,
  type GateSetup,
  type StackUpdate,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { InfoTip } from "@/components/info-tip"
import { ActionButton } from "@/components/setup/action-button"
import {
  CardFailed,
  CardLoading,
  CheckInTerminal,
} from "@/components/setup/card-state"
import { Fold } from "@/components/setup/fold"
import { Headline, StepLine } from "@/components/setup/marks"
import {
  useThingTitle,
  type ThingProps,
  type ThingSize,
} from "@/components/things/context"
import { Dot, type Mark } from "@/components/things/marks"
import { useLate } from "@/hooks/use-live"
import { useUpdate } from "@/hooks/use-update"
import { formatDateTime } from "@/lib/connectors"
import { refusalLine } from "@/lib/setup/setup"
import { thingHref } from "@/lib/things"
import {
  approveUpdate,
  lookForUpdate,
  offerAgain,
  type ApproveOutcome,
  type UpdateLast,
  type UpdateNews,
  type UpdateOffer,
} from "@/lib/update/update"
import { endingOf, LONG_AWAY_MS, type Watch } from "@/lib/update/watch"
import {
  LOOK_PROBLEM,
  newsGroups,
  PHASE_WORDS,
  PHASES,
  shortVersion,
} from "@/lib/update/words"

type Problem = GateSetup["problems"][number]

function NewsList({
  news,
  size,
}: {
  news: readonly UpdateNews[]
  size: ThingSize
}) {
  return (
    <div className="flex flex-col gap-3">
      {newsGroups(news).map(({ title, items }) => (
        <section key={title} aria-label={title}>
          <h4 className="text-xs text-muted-foreground">{title}</h4>
          <ul className="grid grid-cols-1 gap-x-10 @2xl:grid-cols-2">
            {items.map((item) =>
              size === "full" ? (
                <li key={item.title} className="py-1.5 text-sm">
                  {item.title}
                  <p className="text-muted-foreground">{item.text}</p>
                </li>
              ) : (
                <li
                  key={item.title}
                  className="flex min-h-9 items-center text-sm"
                >
                  <span className="min-w-0">{item.title}</span>
                  <InfoTip label={`About: ${item.title}`}>{item.text}</InfoTip>
                </li>
              )
            )}
          </ul>
        </section>
      ))}
    </div>
  )
}

/** In the chat the first few are enough to decide; the rest is one press away. */
const NEWS_IN_CARD = 6

function News({
  news,
  size,
}: {
  news: readonly UpdateNews[]
  size: ThingSize
}) {
  if (news.length === 0) return null
  // In the order the groups show them, so the fold takes from the end.
  const ordered = newsGroups(news).flatMap(({ items }) => items)
  const shown = size === "full" ? ordered : ordered.slice(0, NEWS_IN_CARD)
  const rest = ordered.slice(shown.length)
  return (
    <div>
      <NewsList news={shown} size={size} />
      {rest.length === 0 ? null : (
        <Fold title={`${String(rest.length)} more`}>
          <NewsList news={rest} size={size} />
        </Fold>
      )}
    </div>
  )
}

/** Following an update: where it is, and that being away is part of it. */
function Following({
  watch,
  awaySince,
}: {
  watch: Extract<Watch, { kind: "asked" | "running" }>
  awaySince: number | null
}) {
  const late = useLate(awaySince, LONG_AWAY_MS)
  const phase = watch.kind === "running" ? watch.run?.phase : undefined
  const place = PHASES.findIndex((name) => name === phase)
  const text =
    phase !== undefined
      ? PHASE_WORDS[phase]
      : watch.kind === "asked"
        ? "The Mac is starting the update"
        : "eido is updating"
  return (
    <div className="flex flex-col gap-3">
      <div role="status" className="flex flex-col gap-1">
        <Headline mark="busy">{text}</Headline>
        {awaySince === null ? null : (
          <p className="text-sm text-muted-foreground">
            {late
              ? "This takes longer than it should."
              : "eido is away for about a minute. This comes back by itself."}
          </p>
        )}
      </div>
      {place < 0 ? null : (
        <StepLine
          label={`Part ${String(place + 1)} of ${String(PHASES.length)}`}
          marks={PHASES.map((_, index) =>
            index < place ? "so" : index === place ? "busy" : "past"
          )}
        />
      )}
      {late ? <CheckInTerminal /> : null}
    </div>
  )
}

/** The next step of a problem, unless that step is to open the card the person is looking at. */
const elsewhere = (fix: Problem["fix"]): Problem["fix"] =>
  fix?.kind === "open" && fix.thing === "update" ? undefined : fix

function Ending({
  last,
  size,
  onAsked,
}: {
  last: UpdateLast
  size: ThingSize
  onAsked: () => void
}) {
  const problem = lastUpdateProblem(last)
  const fix = elsewhere(problem?.fix)
  return (
    <div className="flex flex-col gap-3">
      <div role="status" className="flex flex-col gap-1">
        <Headline mark={last.result === "stuck" ? "stopped" : "so"}>
          {problem?.says ?? "eido is updated"}
        </Headline>
        {problem?.means === undefined ? null : (
          <p className="text-sm text-muted-foreground">{problem.means}</p>
        )}
      </div>
      {fix === undefined ? null : (
        <ActionButton action={fix} onDone={onAsked} />
      )}
      <News news={last.news} size={size} />
    </div>
  )
}

/** Why eido cannot install by itself, and what to do about it. */
function BlockedNote({
  blocked,
  onAsked,
}: {
  blocked: NonNullable<StackUpdate["blocked"]>
  onAsked: () => void
}) {
  const problem = blockedProblem(blocked)
  return problem === undefined ? null : (
    <div data-region="blocked" className="flex flex-col gap-3 text-sm">
      <div className="flex flex-col gap-1">
        <p className="flex items-baseline gap-2.5">
          <Dot mark="waits" />
          {problem.says}
        </p>
        {problem.means === undefined ? null : (
          <p className="pl-5 text-muted-foreground">{problem.means}</p>
        )}
      </div>
      {problem.fix === undefined ? null : (
        <ActionButton action={problem.fix} onDone={onAsked} />
      )}
    </div>
  )
}

/** What signing came to, when it did not start an update. */
function outcomeLine(outcome: Exclude<ApproveOutcome, { status: "sent" }>): {
  role: "status" | "alert"
  text: string
} {
  switch (outcome.status) {
    case "cancelled":
      return { role: "status", text: "Not signed. Nothing was installed." }
    case "too-late":
      return { role: "status", text: "This offer ran out. Look again." }
    case "mismatch":
      return {
        role: "alert",
        text: "The Mac prepared something other than what was shown, so nothing was signed. Check what is shown now, then try again.",
      }
    case "failed":
      return { role: "alert", text: outcome.message }
  }
}

function Offer({
  offer,
  size,
  children,
}: {
  offer: UpdateOffer
  size: ThingSize
  /** The button, or why there is none. */
  children: React.ReactNode
}) {
  const smaller = offer.details.length + offer.more
  return (
    <div className="flex flex-col gap-4">
      <News news={offer.news} size={size} />
      {smaller === 0 ? null : (
        <div className="-my-2">
          <Fold
            title={`${String(smaller)} smaller ${smaller === 1 ? "change" : "changes"}`}
          >
            <ul className="flex flex-col gap-1.5 pb-2 text-sm text-muted-foreground">
              {offer.details.map((line, index) => (
                <li key={index} className="break-words">
                  {line}
                </li>
              ))}
              {offer.more === 0 ? null : <li>and {offer.more} more</li>}
            </ul>
          </Fold>
        </div>
      )}
      {offer.macSteps.length === 0 ? null : (
        <section aria-label="Afterwards, for you" className="text-sm">
          <h4 className="pb-1 text-xs text-muted-foreground">
            Afterwards, for you
          </h4>
          <ul className="flex flex-col gap-1.5">
            {offer.macSteps.map((step) => (
              <li key={step} className="flex items-baseline gap-2.5">
                <Dot mark="waits" />
                {step}
              </li>
            ))}
          </ul>
        </section>
      )}
      <ul
        aria-label="Before you install"
        className="flex flex-col gap-1.5 border-l-2 border-flow pl-3 text-sm"
      >
        <li>eido is away for about a minute while it restarts.</li>
        {offer.databaseChanges ? (
          <li>
            This version stores your data in a new form. A copy is made first,
            so eido can go back.
          </li>
        ) : null}
        {offer.testsNotRun.length === 0 ? null : (
          <li>Tests not run: {offer.testsNotRun.join(", ")}.</li>
        )}
      </ul>
      {children}
    </div>
  )
}

/** The version that runs and what looking for a newer one came to. */
function standing(update: StackUpdate): { mark: Mark; text: string } | null {
  if (update.offer !== undefined)
    return { mark: "waits", text: "A newer eido is ready" }
  if (update.looking) return { mark: "busy", text: "Looking for updates…" }
  if (update.lookProblem !== undefined)
    return { mark: "past", text: LOOK_PROBLEM[update.lookProblem] }
  if (update.wentBackFrom !== undefined)
    return {
      mark: "so",
      text: "The newest eido did not work on this Mac",
    }
  return update.lookedAt === undefined
    ? null
    : { mark: "so", text: "eido is up to date" }
}

function VersionLine({ update }: { update: StackUpdate }) {
  const { running, offer, lookedAt } = update
  const parts = [
    offer !== undefined
      ? `From ${shortVersion(offer.from)} to ${shortVersion(offer.commit)}`
      : running === undefined
        ? undefined
        : `Version ${shortVersion(running.commit)}${
            running.since === undefined
              ? ""
              : `, since ${formatDateTime(running.since)}`
          }`,
    lookedAt === undefined || offer !== undefined
      ? undefined
      : `Looked ${formatDateTime(lookedAt)}`,
  ].filter((part) => part !== undefined)
  return parts.length === 0 ? null : (
    <p className="text-sm text-muted-foreground tabular-nums">
      {parts.map((part) => (
        <span key={part} className="block">
          {part}
        </span>
      ))}
    </p>
  )
}

function Standing({
  update,
  size,
  quiet,
  onLook,
  onAgain,
  onSigned,
  onStale,
}: {
  update: StackUpdate
  size: ThingSize
  /** Something above already says how eido stands. */
  quiet: boolean
  onLook: () => Promise<string | null>
  onAgain: () => Promise<string | null>
  onSigned: () => void
  /** What is on screen may not be so any more: ask the Mac again. */
  onStale: () => void
}) {
  const { offer, blocked, wentBackFrom } = update
  const [busy, setBusy] = React.useState<
    "looking" | "again" | "signing" | null
  >(null)
  const [line, setLine] = React.useState<{
    role: "status" | "alert"
    text: string
  } | null>(null)
  const ranOut = useLate(
    offer === undefined ? null : Date.parse(offer.expiresAt),
    0
  )
  const now = standing(update)
  const looking = busy === "looking" || update.looking

  async function ask(
    as: "looking" | "again",
    request: () => Promise<string | null>
  ) {
    setBusy(as)
    setLine(null)
    const refused = await request()
    setBusy(null)
    if (refused !== null) setLine({ role: "alert", text: refused })
  }
  async function install(shown: UpdateOffer) {
    setBusy("signing")
    setLine(null)
    const outcome = await approveUpdate(shown)
    setBusy(null)
    if (outcome.status === "sent") {
      onSigned()
      return
    }
    setLine(outcomeLine(outcome))
    if (outcome.status === "mismatch") onStale()
  }

  const lookButton = (primary: boolean) => (
    <Button
      variant={primary ? "default" : "outline"}
      disabled={looking || busy !== null}
      onClick={() => void ask("looking", onLook)}
      className="h-11 self-start px-4"
    >
      {looking
        ? "Looking…"
        : update.lookedAt === undefined
          ? "Look for updates"
          : "Look again"}
    </Button>
  )
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <div role="status" data-region="standing">
          {now === null || (quiet && offer === undefined) ? null : (
            <Headline mark={now.mark}>{now.text}</Headline>
          )}
        </div>
        <VersionLine update={update} />
      </div>
      {offer === undefined ? (
        <>
          {blocked === undefined ? null : (
            <BlockedNote blocked={blocked} onAsked={onStale} />
          )}
          {wentBackFrom === undefined ? null : (
            <div data-region="went-back" className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground">
                eido went back from version {shortVersion(wentBackFrom)}, so it
                is not offered again by itself. A newer one will be.
              </p>
              <Button
                variant="outline"
                disabled={looking || busy !== null}
                onClick={() => void ask("again", onAgain)}
                className="h-11 self-start px-4"
              >
                Try it again
              </Button>
            </div>
          )}
          {lookButton(update.lookedAt === undefined && !quiet)}
        </>
      ) : (
        <Offer offer={offer} size={size}>
          {blocked !== undefined ? (
            <>
              <BlockedNote blocked={blocked} onAsked={onStale} />
              {lookButton(false)}
            </>
          ) : ranOut ? (
            <>
              <p className="text-sm">
                This offer ran out. Looking again takes a moment.
              </p>
              {lookButton(true)}
            </>
          ) : (
            <ConfirmButton
              strength="passkey"
              action="Install"
              busy={busy === "signing"}
              disabled={busy !== null}
              onConfirm={() => install(offer)}
              className="h-11 self-start px-4"
            />
          )}
        </Offer>
      )}
      {line === null ? null : (
        <p
          role={line.role}
          data-region="outcome"
          className={
            line.role === "alert"
              ? "text-sm text-destructive"
              : "text-sm text-muted-foreground"
          }
        >
          {line.text}
        </p>
      )}
    </div>
  )
}

/** The version that runs, a newer one with what it changes, and the update while it runs. */
export default function UpdateCard({ size }: ThingProps) {
  const { live, watch, refresh, follow } = useUpdate(() =>
    window.location.replace(thingHref("update", {}, { full: size === "full" }))
  )
  const following = watch.kind === "asked" || watch.kind === "running"
  useThingTitle(following ? "eido is updating" : null)
  if (live.status === "loading") return <CardLoading label="Loading updates…" />
  if (live.status === "failed" && live.why === "expired")
    return <CardFailed why="expired" onRetry={refresh} />
  if (watch.kind === "asked" || watch.kind === "running")
    return (
      <Following
        watch={watch}
        awaySince={live.status === "failed" ? live.since : live.missedSince}
      />
    )
  if (live.status === "failed")
    return <CardFailed why={live.why} onRetry={refresh} />

  const update = live.value
  const ending = endingOf(watch, update)
  return (
    <div className="flex flex-col gap-4">
      {ending === undefined ? null : (
        <Ending last={ending} size={size} onAsked={refresh} />
      )}
      {ending?.result === "stuck" ? null : (
        <div className={ending === undefined ? "" : "border-t pt-4"}>
          <Standing
            update={update}
            size={size}
            quiet={ending !== undefined}
            onLook={async () => {
              const refused = refusalLine(await lookForUpdate())
              refresh()
              return refused
            }}
            onAgain={async () => {
              const refused = refusalLine(await offerAgain())
              refresh()
              return refused
            }}
            onSigned={() => follow(update)}
            onStale={refresh}
          />
        </div>
      )}
    </div>
  )
}
