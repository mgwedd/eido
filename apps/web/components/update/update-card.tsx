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
import { CardFailed, CardLoading } from "@/components/setup/card-state"
import { Fold } from "@/components/setup/fold"
import { Bullet, Headline, PRESS, StepLine } from "@/components/setup/marks"
import { CheckInTerminal } from "@/components/setup/terminal-command"
import {
  useThingTitle,
  type ThingProps,
  type ThingSize,
} from "@/components/things/context"
import type { Mark } from "@/components/things/marks"
import { ProblemLine } from "@/components/trace-lines"
import { useHeadingFocus } from "@/hooks/use-heading-focus"
import { gentle, useLate, useLive, type LiveFailure } from "@/hooks/use-live"
import { useUpdate } from "@/hooks/use-update"
import type { GateOutcome } from "@/lib/admin/gate"
import { formatDateTime } from "@/lib/connectors"
import { loadSetup, refusalLine } from "@/lib/setup/setup"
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
  KEEPS_WORKING,
  LOOK_MEANS,
  LOOK_PROBLEM,
  newsGroups,
  PHASE_WORDS,
  PHASES,
  shortVersion,
} from "@/lib/update/words"

type Problem = GateSetup["problems"][number]
type HeadingRef = React.Ref<HTMLHeadingElement>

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
                  className="flex min-h-9 items-center gap-1 text-sm"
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

/** What an update is doing, and what it means for the person; only what is known to be so. */
function following(
  watch: Extract<Watch, { kind: "asked" | "running" }>,
  away: boolean,
  late: boolean
): { title: string; text: string } {
  const phase = watch.kind === "running" ? watch.run?.phase : undefined
  if (late)
    return {
      title: "This takes longer than it should",
      text: "The Mac goes on by itself, and back to the old version if the new one does not work.",
    }
  // The last thing heard is over by now.
  if (away || (watch.kind === "running" && phase === undefined))
    return {
      title: "eido is away for a moment",
      text: "It restarts during an update, for about a minute. This page comes back by itself.",
    }
  if (phase === undefined || KEEPS_WORKING.has(phase))
    return {
      title:
        phase === undefined
          ? "The Mac is starting the update"
          : PHASE_WORDS[phase],
      text: "This takes a few minutes. eido keeps working, and you can leave this page.",
    }
  return {
    title: PHASE_WORDS[phase],
    text: "eido is away for about a minute. This page comes back by itself.",
  }
}

/** Following an update: where it is, and that being away is part of it. */
function Following({
  watch,
  awaySince,
  heading,
}: {
  watch: Extract<Watch, { kind: "asked" | "running" }>
  awaySince: number | null
  heading: HeadingRef
}) {
  const late = useLate(awaySince, LONG_AWAY_MS)
  const phase = watch.kind === "running" ? watch.run?.phase : undefined
  const { title, text } = following(watch, awaySince !== null, late)
  const heard = PHASES.findIndex((name) => name === phase)
  // Away means that it has come to the part eido is stopped for.
  const place =
    heard < 0 || awaySince === null
      ? heard
      : Math.max(heard, PHASES.indexOf("stopping"))
  return (
    <div className="flex flex-col gap-3">
      <div role="status" className="flex flex-col gap-1">
        <Headline ref={heading} mark="busy">
          {title}
        </Headline>
        <p className="text-sm text-muted-foreground">{text}</p>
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
  heading,
  onAsked,
}: {
  last: UpdateLast
  size: ThingSize
  heading: HeadingRef | undefined
  onAsked: () => void
}) {
  const problem = lastUpdateProblem(last)
  const fix = elsewhere(problem?.fix)
  return (
    <div className="flex flex-col gap-3">
      <div role="status" className="flex flex-col gap-1">
        <Headline
          ref={heading}
          mark={last.result === "stuck" ? "stopped" : "so"}
        >
          {problem?.says ?? "eido is updated"}
        </Headline>
        {problem?.means === undefined ? null : (
          <p className="text-sm text-muted-foreground">{problem.means}</p>
        )}
      </div>
      {fix === undefined ? null : (
        <ActionButton action={fix} onDone={onAsked} />
      )}
      {/* Of a version that is not in, nothing is new here. */}
      {last.result === "installed" ? (
        <News news={last.news} size={size} />
      ) : null}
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
        <p className="flex items-start gap-2.5">
          <Bullet mark="waits" />
          {problem.says}
        </p>
        {problem.means === undefined ? null : (
          <p className="pl-6 text-muted-foreground">{problem.means}</p>
        )}
      </div>
      {problem.fix === undefined ? null : (
        <ActionButton action={problem.fix} onDone={onAsked} />
      )}
    </div>
  )
}

/** What a press came to, under the buttons. */
type Line = { role: "status" | "alert"; text: string }

const refusal = (outcome: GateOutcome<unknown>): Line | null => {
  const text = refusalLine(outcome)
  return text === null ? null : { role: "alert", text }
}

/** The Mac asks GitHub once a minute at most, and then answers with what it found before. */
const lookLine = (outcome: GateOutcome<StackUpdate>): Line | null =>
  outcome.kind === "ok" && !outcome.value.looking
    ? {
        role: "status",
        text: "eido looked less than a minute ago. Try again in a minute.",
      }
    : refusal(outcome)

/** What signing came to, when it did not start an update. */
function outcomeLine(
  outcome: Exclude<ApproveOutcome, { status: "sent" }>
): Line {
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

/** That this very version did not work here before, and why when that is still known. */
function lastTime({ offer, last, wentBackFrom }: StackUpdate): string | null {
  const known = last?.commit === offer?.commit && last?.result === "went_back"
  if (!known && wentBackFrom !== offer?.commit) return null
  const means = known ? lastUpdateProblem(last)?.means : undefined
  return `eido went back from this version last time.${means === undefined ? "" : ` ${means}`}`
}

function Offer({
  offer,
  before,
  size,
  children,
}: {
  offer: UpdateOffer
  /** What happened with this version before (`lastTime`). */
  before: string | null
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
            title={`${String(smaller)} ${offer.news.length === 0 ? "small" : "smaller"} ${smaller === 1 ? "change" : "changes"}`}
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
              <li key={step} className="flex items-start gap-2.5">
                <Bullet mark="waits" />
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
        {before === null ? null : <li>{before}</li>}
        <li>It takes a few minutes. eido is away for about one of them.</li>
        {offer.databaseChanges ? (
          <li>
            This version stores your data in a new form. A copy is made first,
            so eido can go back.
          </li>
        ) : null}
        {offer.testsNotRun.length === 0 ? null : (
          <li>
            Tests not run: {offer.testsNotRun.join(", ")}.{" "}
            <InfoTip label="About tests not run">
              GitHub leaves a test out when a change does not touch what it
              tests, or stops it when a newer change comes in.
            </InfoTip>
          </li>
        )}
      </ul>
      {children}
    </div>
  )
}

/** The version that runs and what looking for a newer one came to. */
function standing(
  update: StackUpdate
): { mark: Mark; text: string; means?: string } | null {
  if (update.offer !== undefined)
    return { mark: "waits", text: "A newer eido is ready" }
  if (update.looking) return { mark: "busy", text: "Looking for updates…" }
  if (update.lookProblem !== undefined)
    return {
      mark: "past",
      text: LOOK_PROBLEM[update.lookProblem],
      means: LOOK_MEANS[update.lookProblem],
    }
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
  heading,
  onLook,
  onAgain,
  onSigned,
  onStale,
}: {
  update: StackUpdate
  size: ThingSize
  /** Something above already says how eido stands. */
  quiet: boolean
  heading: HeadingRef | undefined
  onLook: () => Promise<Line | null>
  onAgain: () => Promise<Line | null>
  onSigned: () => void
  /** What is on screen may not be so any more: ask the Mac again. */
  onStale: () => void
}) {
  const { offer, blocked, wentBackFrom } = update
  const [busy, setBusy] = React.useState<
    "looking" | "again" | "signing" | null
  >(null)
  const [line, setLine] = React.useState<Line | null>(null)
  const ranOut = useLate(
    offer === undefined ? null : Date.parse(offer.expiresAt),
    0
  )
  const now = standing(update)
  const looking = busy === "looking" || update.looking

  async function ask(
    as: "looking" | "again",
    request: () => Promise<Line | null>
  ) {
    setBusy(as)
    setLine(null)
    const said = await request()
    setBusy(null)
    setLine(said)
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
      focusableWhenDisabled
      onClick={() => void ask("looking", onLook)}
      className={PRESS}
    >
      {looking
        ? "Looking…"
        : wentBackFrom !== undefined && offer === undefined
          ? "Look for a newer one"
          : update.lookedAt === undefined && update.lookProblem === undefined
            ? "Look for updates"
            : "Look again"}
    </Button>
  )
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <div
          role="status"
          data-region="standing"
          className="flex flex-col gap-1"
        >
          {now === null || (quiet && offer === undefined) ? null : (
            <>
              <Headline ref={heading} mark={now.mark}>
                {now.text}
              </Headline>
              {now.means === undefined ? null : (
                <p className="text-sm">{now.means}</p>
              )}
            </>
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
                {quiet
                  ? "That version"
                  : `eido went back from version ${shortVersion(wentBackFrom)}, so it`}{" "}
                is not offered again by itself. A newer one will be.
              </p>
              <Button
                variant="outline"
                disabled={looking || busy !== null}
                focusableWhenDisabled
                onClick={() => void ask("again", onAgain)}
                className={PRESS}
              >
                Try it again
              </Button>
            </div>
          )}
          {lookButton(update.lookedAt === undefined && !quiet)}
        </>
      ) : (
        <Offer offer={offer} before={lastTime(update)} size={size}>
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
              focusableWhenDisabled
              onConfirm={() => install(offer)}
              className={PRESS}
            />
          )}
        </Offer>
      )}
      {line === null ? null : line.role === "alert" ? (
        <ProblemLine data-region="outcome">{line.text}</ProblemLine>
      ) : (
        <p
          role="status"
          data-region="outcome"
          className="text-sm text-muted-foreground"
        >
          {line.text}
        </p>
      )}
    </div>
  )
}

/**
 * No answer about updates. When damaged settings are why, the card says what the health card says
 * and gives its step, so there is one command on the screen and not two.
 */
function Unread({ why, onRetry }: { why: LiveFailure; onRetry: () => void }) {
  const { live } = useLive(loadSetup, (_, tries) => gentle(tries))
  if (live.status === "loading") return <CardLoading label="Loading updates…" />
  const settings =
    live.status === "ready"
      ? live.value.problems.find(
          ({ check, level }) => check === "mac.settings" && level === "stop"
        )
      : undefined
  if (settings?.fix === undefined)
    return <CardFailed why={why} onRetry={onRetry} />
  return (
    <div className="flex flex-col gap-3">
      <div role="status" className="flex flex-col gap-1">
        <p className="flex items-start gap-2.5 text-sm">
          <Bullet mark="stopped" />
          {settings.says}
        </p>
        {settings.means === undefined ? null : (
          <p className="pl-6 text-sm text-muted-foreground">{settings.means}</p>
        )}
      </div>
      <ActionButton action={settings.fix} onDone={onRetry} />
    </div>
  )
}

/** The version that runs, a newer one with what it changes, and the update while it runs. */
export default function UpdateCard({ size }: ThingProps) {
  const { live, watch, refresh, follow } = useUpdate(() =>
    window.location.replace(thingHref("update", {}, { full: size === "full" }))
  )
  const runs = watch.kind === "asked" || watch.kind === "running"
  useThingTitle(runs ? "eido is updating" : null)
  const known = live.status === "ready" ? live.value : undefined
  const ending = known === undefined ? undefined : endingOf(watch, known)
  const offered = known?.offer !== undefined
  const { box, heading, tell } = useHeadingFocus(
    runs ? "runs" : offered ? "offer" : ending === undefined ? "" : "ending"
  )
  if (live.status === "loading") return <CardLoading label="Loading updates…" />
  if (live.status === "failed" && live.why === "expired")
    return <CardFailed why="expired" onRetry={refresh} />
  if (watch.kind === "asked" || watch.kind === "running")
    return (
      <div {...box}>
        <Following
          watch={watch}
          awaySince={live.status === "failed" ? live.since : live.missedSince}
          heading={heading}
        />
      </div>
    )
  if (live.status === "failed")
    return <Unread why={live.why} onRetry={refresh} />

  const update = live.value
  return (
    <div {...box} className="flex flex-col gap-4">
      {ending === undefined ? null : (
        <Ending
          last={ending}
          size={size}
          heading={offered ? undefined : heading}
          onAsked={refresh}
        />
      )}
      {ending?.result === "stuck" ? null : (
        <div className={ending === undefined ? "" : "border-t pt-4"}>
          <Standing
            update={update}
            size={size}
            quiet={ending !== undefined}
            heading={ending === undefined || offered ? heading : undefined}
            onLook={async () => {
              tell("asked")
              const said = lookLine(await lookForUpdate())
              refresh()
              return said
            }}
            onAgain={async () => {
              tell("asked")
              const said = refusal(await offerAgain())
              refresh()
              return said
            }}
            onSigned={() => {
              tell("moved")
              follow(update)
            }}
            onStale={refresh}
          />
        </div>
      )}
    </div>
  )
}
