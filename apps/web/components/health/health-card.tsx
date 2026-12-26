"use client"

import { ChevronDown } from "lucide-react"
import * as React from "react"

import type { GateSetup } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { AdminProvider } from "@/components/admin-step-up"
import { Parts } from "@/components/health/parts"
import { RecordRows, ThisVersion, useRecord } from "@/components/health/record"
import { CHEVRON, Section } from "@/components/health/section"
import { OpenFull, UnlockedFor } from "@/components/settings-parts"
import { ActionButton } from "@/components/setup/action-button"
import {
  CardFailed,
  CardLoading,
  NotHeard,
} from "@/components/setup/card-state"
import { Bullet, Headline } from "@/components/setup/marks"
import { CheckInTerminal } from "@/components/setup/terminal-command"
import {
  useThingTitle,
  type ThingProps,
  type ThingSize,
} from "@/components/things/context"
import type { Mark } from "@/components/things/marks"
import { gentle, useLive } from "@/hooks/use-live"
import { useHeadingFocus } from "@/hooks/use-heading-focus"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { healthTitle, loadParts, moving } from "@/lib/admin/status"
import { formatDateTime } from "@/lib/connectors"
import type { SectionLoad } from "@/lib/settings"
import { loadSetup, sortProblems, type SetupProblem } from "@/lib/setup/setup"
import { count } from "@/lib/setup/words"
import { formatTime } from "@/lib/simplefin-sync"

const LEVEL_MARK: Record<SetupProblem["level"], Mark> = {
  stop: "stopped",
  warn: "waits",
  note: "so",
}

/** One problem: what is so, then, opened, what it means and the one next step. */
function ProblemRow({
  problem,
  open,
  onAsked,
}: {
  problem: SetupProblem
  open: boolean
  onAsked: () => void
}) {
  return (
    <li>
      <Collapsible defaultOpen={open}>
        <CollapsibleTrigger className="group/row flex min-h-11 w-full items-start gap-2.5 rounded-lg py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
          <span className="flex h-5 items-center">
            <Bullet mark={LEVEL_MARK[problem.level]} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-xs text-muted-foreground">
              {problem.title}
            </span>
            <span className="text-sm">{problem.says}</span>
          </span>
          <ChevronDown aria-hidden className={CHEVRON} />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="flex flex-col gap-3 pb-3 pl-6">
            {problem.means === undefined ? null : (
              <p className="text-sm text-muted-foreground">{problem.means}</p>
            )}
            {problem.fix === undefined ? null : (
              <ActionButton
                action={problem.fix}
                primary={problem.level !== "note"}
                onDone={onAsked}
              />
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  )
}

const keyOf = ({ check, code }: SetupProblem): string => `${check}/${code}`

function Problems({
  problems,
  label,
  onAsked,
}: {
  problems: readonly SetupProblem[]
  label: string
  onAsked: () => void
}) {
  if (problems.length === 0) return null
  return (
    <ul aria-label={label} className="divide-y">
      {problems.map((problem, index) => (
        <ProblemRow
          key={keyOf(problem)}
          problem={problem}
          open={problem.level !== "note" && index === 0}
          onAsked={onAsked}
        />
      ))}
    </ul>
  )
}

/** What the headline says about the problems found, or not found. */
function headline(
  setup: GateSetup,
  wrong: readonly SetupProblem[]
): { text: string; mark: Mark } {
  const [first] = wrong
  if (first !== undefined)
    return {
      text: count(wrong.length, "thing needs you", "things need you"),
      mark: LEVEL_MARK[first.level],
    }
  return setup.mac === "answering"
    ? { text: "Everything works", mark: "so" }
    : { text: "Only half of eido is answering", mark: "stopped" }
}

const valueOf = <T,>(load: SectionLoad<T> | null): T | undefined =>
  load?.status === "ready" ? load.value : undefined

function Health({ size }: { size: ThingSize }) {
  const setup = useLive(loadSetup, (now, tries) => {
    if (now.status === "failed")
      return now.why === "expired" ? null : gentle(tries)
    if (now.status !== "ready") return null
    const calm =
      now.missedSince === null &&
      now.value.mac === "answering" &&
      sortProblems(now.value).wrong.length === 0
    return calm ? null : gentle(tries)
  })
  const parts = useLive(loadParts, (now) =>
    now.status === "ready" &&
    now.value.supervisor === "available" &&
    now.value.jobs.processes.some(moving)
      ? 2_000
      : null
  )
  /** Pressed by the person; the reads the card makes by itself stay quiet. */
  const [looking, setLooking] = React.useState(false)
  const { record, checking, check, read } = useRecord()
  const again = () => {
    setup.refresh()
    parts.refresh()
    read()
  }
  const tellOthers = useSettingsChanged(again)
  const processes =
    parts.live.status === "ready" && parts.live.value.supervisor === "available"
      ? parts.live.value.jobs.processes
      : undefined
  useThingTitle(
    setup.live.status === "ready"
      ? healthTitle(setup.live.value, processes, {
          backup: valueOf(record.backup),
          chain: valueOf(record.chain),
        })
      : null
  )

  // What was put right leaves the list, and takes the button that was pressed with it.
  const { box, heading } = useHeadingFocus(
    setup.live.status === "ready"
      ? sortProblems(setup.live.value).wrong.map(keyOf).join(" ")
      : ""
  )

  if (setup.live.status === "loading")
    return <CardLoading label="Checking eido…" />
  if (setup.live.status === "failed")
    return <CardFailed why={setup.live.why} onRetry={again} />
  const { value, at, missedSince } = setup.live
  const { wrong, notes } = sortProblems(value)
  const top = headline(value, wrong)
  return (
    <div {...box} className="flex flex-col gap-3">
      <UnlockedFor />
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-2">
        <div role="status" data-region="health">
          <Headline ref={heading} mark={top.mark}>
            {top.text}
          </Headline>
        </div>
        <Button
          variant="ghost"
          disabled={looking && setup.reading}
          focusableWhenDisabled
          onClick={() => {
            setLooking(true)
            again()
          }}
          className="-mr-2 h-auto min-h-11 flex-col gap-0 px-3 py-1 aria-disabled:opacity-50"
        >
          {looking && setup.reading ? "Looking…" : "Look again"}{" "}
          <span className="text-xs font-normal text-muted-foreground">
            Looked at {formatTime(new Date(at).toISOString())}
          </span>
        </Button>
      </div>
      {value.mac === "answering" ? null : (
        <div className="flex flex-col gap-2">
          <p className="text-sm">
            The part that keeps eido running is not answering on the Mac, so
            some checks are missing here.
          </p>
          <CheckInTerminal />
        </div>
      )}
      <Problems problems={wrong} label="Needs you" onAsked={again} />
      <Problems problems={notes} label="Worth knowing" onAsked={again} />
      <div className="flex flex-col">
        {value.repaired.length === 0 ? null : (
          <Section title="Already fixed" mark="so" open={size === "full"}>
            <ul className="flex flex-col gap-2">
              {value.repaired.map(({ says, at }) => (
                <li key={`${at} ${says}`} className="flex flex-col text-sm">
                  {says}
                  <time dateTime={at} className="text-xs text-muted-foreground">
                    {formatDateTime(at)}
                  </time>
                </li>
              ))}
            </ul>
          </Section>
        )}
        <Parts
          live={parts.live}
          size={size}
          onAsked={() => {
            again()
            tellOthers()
          }}
        />
        <div className="border-t pt-1">
          <RecordRows
            record={record}
            backupTold={value.problems.some(
              ({ feature }) => feature === "backup"
            )}
            checking={checking}
            onCheck={check}
          />
        </div>
      </div>
      {size === "full" ? (
        <ThisVersion />
      ) : (
        <OpenFull kind="health">Start at login and version</OpenFull>
      )}
      <NotHeard since={missedSince} />
    </div>
  )
}

/** The doctor: what is wrong and its one next step, what eido put right, what runs. */
export default function HealthCard({ size }: ThingProps) {
  return (
    <AdminProvider>
      <Health size={size} />
    </AdminProvider>
  )
}
