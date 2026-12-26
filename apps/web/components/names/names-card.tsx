"use client"

import * as React from "react"

import type {
  AccessConfirm,
  GateAccessGroup,
  GateAccessRules,
  GateAccessView,
  GateStandIns,
} from "@eido/schemas"
import {
  noticeOf,
  SignInLink,
  type BarNotice,
} from "@/components/access/access-bar"
import { AccessCarried } from "@/components/access/access-carried"
import { savedNotice } from "@/components/access/access-editor"
import { ReadProblem } from "@/components/day-section"
import { InfoTip } from "@/components/info-tip"
import { LoadingRows, OpenButton } from "@/components/list-parts"
import { HiddenNames, NameSearch, rowId } from "@/components/names/hidden-names"
import { NameForm } from "@/components/names/name-form"
import { ShownNames } from "@/components/names/shown-names"
import { StartOver } from "@/components/names/start-over"
import { useAct, type Said } from "@/components/names/use-act"
import { Group, UNREACHABLE } from "@/components/settings-parts"
import type { ThingProps } from "@/components/things/context"
import { ProblemLine } from "@/components/trace-lines"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { useWorkChanged } from "@/hooks/use-work-changed"
import {
  loadAccess,
  saveAccess,
  type AccessLoad,
  type AccessSave,
} from "@/lib/access/api"
import { saveGroup } from "@/lib/access/draft"
import {
  findStandIns,
  startOver,
  type HiddenPerson,
  type StandInsLoad,
} from "@/lib/names/api"
import { hideAgain, READERS, type NameDraft } from "@/lib/names/shown"
import type { ViewLoad } from "@/lib/owner-settings"
import type { ThingParams } from "@/lib/things"

const LOADING = { status: "loading" } as const
type Loading = typeof LOADING

/** What to say when the rules were not saved. Here nothing of the owner's is left over them. */
const notSaved = (
  outcome: Exclude<AccessSave, { status: "saved" }>,
  settle: (outcome: AccessSave) => void
): BarNotice =>
  outcome.status === "stale"
    ? {
        role: "alert",
        text: "Your access rules changed somewhere else, so nothing was saved. This is how they are now.",
      }
    : noticeOf(outcome, settle)

/** What to say when starting over did not come through. Asking again does no harm. */
function notReset(
  outcome: Exclude<ViewLoad<GateStandIns>, { status: "ready" }>
): BarNotice {
  switch (outcome.status) {
    case "expired":
      return {
        role: "alert",
        text: "Your session ended. Nothing changed.",
        signIn: true,
      }
    case "unreachable":
      return {
        role: "alert",
        text: "No answer from your Mac, so this may not have happened. Try again.",
      }
    case "error":
      return { role: "alert", text: "Not done. Try again." }
  }
}

/** Reads the access rules, and whom the readers know by a stand-in. */
function useNames(first: string, paused: boolean) {
  const [access, setAccess] = React.useState<AccessLoad | Loading>(LOADING)
  const [find, setFind] = React.useState(first)
  const [found, setFound] = React.useState<{
    /** What it answers, so that an answer to one search never stands under another. */
    find: string
    load: StandInsLoad | Loading
  }>({ find: first, load: LOADING })
  const [attempt, setAttempt] = React.useState(0)
  /** Counts the changes sent, so that a read from before one is not taken for what is so now. */
  const sent = React.useRef(0)

  React.useEffect(() => {
    const controller = new AbortController()
    const before = sent.current
    loadAccess(controller.signal).then(
      (next) => {
        if (sent.current !== before) return
        // A read that fails behind the rows leaves them on screen.
        setAccess((now) =>
          now.status === "ready" && next.status !== "ready" ? now : next
        )
      },
      () => {
        // Aborted; nothing to show.
      }
    )
    return () => controller.abort()
  }, [attempt])

  React.useEffect(() => {
    const controller = new AbortController()
    const before = sent.current
    findStandIns(find, controller.signal).then(
      (load) => {
        if (sent.current !== before) return
        setFound((now) =>
          now.find === find &&
          now.load.status === "ready" &&
          load.status !== "ready"
            ? now
            : { find, load }
        )
      },
      () => {
        // Aborted; nothing to show.
      }
    )
    return () => controller.abort()
  }, [attempt, find])

  const again = React.useCallback(() => setAttempt((n) => n + 1), [])
  useRefreshOnReturn(again, { paused })
  const changed = useSettingsChanged(again)
  // Closing access lets go of what waited under it.
  const workChanged = useWorkChanged()

  /** Sends a change; a read under way meanwhile is not taken. */
  async function send<T>(change: () => Promise<T>): Promise<T> {
    sent.current += 1
    const outcome = await change()
    sent.current += 1
    return outcome
  }

  return {
    access,
    /** Shows the rules in force as saving them, or looking again after it, found them. */
    adopt: (outcome: AccessSave) => {
      if (outcome.status !== "saved" && outcome.status !== "stale") return
      setAccess({ status: "ready", view: outcome.view })
      if (outcome.status !== "saved") return
      changed()
      workChanged()
    },
    found: found.find === find ? found.load : LOADING,
    find,
    setFind,
    save: (...change: Parameters<typeof saveAccess>) =>
      send(() => saveAccess(...change)),
    reset: async () => {
      const outcome = await send(startOver)
      if (outcome.status !== "ready") return outcome
      // Everyone's stand-ins are new, so nothing that was looked for is there.
      setFind("")
      setFound({ find: "", load: outcome })
      changed()
      return outcome
    },
    retry: () => {
      setAccess((now) => (now.status === "ready" ? now : LOADING))
      setFound((now) =>
        now.load.status === "ready" && now.load.view.readable
          ? now
          : { ...now, load: LOADING }
      )
      again()
    },
  }
}

/** The part of the card that says what adding by hand, and hiding again, came to. */
const SHOWN = "shown"
const OVER = "over"

/**
 * Who is hidden from the readers outside the Mac, who stands behind each stand-in, and whose real
 * name always shows (ADR 0025). `params.find` looks someone up.
 */
function Names({ params, size }: ThingProps) {
  const { busy, act, say, clear, saidAt } = useAct()
  const { access, adopt, save, found, find, setFind, reset, retry } = useNames(
    params["find"] ?? "",
    busy !== null
  )
  /** Where a name is being added: by hand, or under the row of one person. */
  const [adding, setAdding] = React.useState<string | null>(null)
  /** Where a form was just cancelled: its button takes the focus back. */
  const [back, setBack] = React.useState<string | null>(null)
  const [sure, setSure] = React.useState(false)
  const [needsPasskey, setNeedsPasskey] = React.useState<string | null>(null)
  /** Empties the search box after a reset. */
  const [resets, setResets] = React.useState(0)

  if (access.status === "expired" || found.status === "expired")
    return (
      <div className="flex flex-wrap items-center gap-x-3">
        <p role="alert" className="text-sm">
          Your session ended.
        </p>
        <SignInLink />
      </div>
    )
  if (access.status === "unreachable" && found.status === "unreachable")
    return <ReadProblem text={UNREACHABLE} onRetry={retry} />
  if (access.status === "older" || found.status === "older")
    return (
      <p role="alert" className="text-sm">
        eido on your Mac is out of date. Update it to see who is hidden.
      </p>
    )

  const view = access.status === "ready" ? access.view : undefined
  const canAdd = view?.verified === true
  /** The full size goes on with what is looked for here. */
  const opens: ThingParams = find === "" ? {} : { find }

  /**
   * Puts rules in force. `said` words what that came to, and is asked again when no answer said it
   * and the owner looks later.
   */
  async function put(
    { hash }: GateAccessView,
    rules: GateAccessRules,
    strength: AccessConfirm,
    said: (outcome: AccessSave, settle: (later: AccessSave) => void) => Said
  ): Promise<Said> {
    const settle = (outcome: AccessSave): Said => {
      adopt(outcome)
      return said(outcome, (later) => say(settle(later)))
    }
    return settle(await save({ rules, replaces: hash }, strength))
  }

  const add = (at: string, from: GateAccessView, group: GateAccessGroup) =>
    act(at, () =>
      put(
        from,
        saveGroup(from.rules, group),
        "passkey",
        (outcome, settle): Said => {
          if (outcome.status !== "saved")
            return { at, notice: notSaved(outcome, settle) }
          setAdding(null)
          return {
            at,
            notice: { role: "status", text: `${group.name} always shows now.` },
          }
        }
      )
    )

  const hide = (from: GateAccessView, group: GateAccessGroup) =>
    act(group.id, () =>
      put(
        from,
        hideAgain(from.rules, group),
        needsPasskey === group.id ? "passkey" : "tap",
        (outcome, settle): Said => {
          setNeedsPasskey(outcome.status === "opens" ? group.id : null)
          return {
            at: SHOWN,
            notice:
              outcome.status === "saved"
                ? { role: "status", text: `${group.name} is hidden again.` }
                : notSaved(outcome, settle),
          }
        }
      )
    )

  const over = () =>
    act(OVER, async (): Promise<Said> => {
      const outcome = await reset()
      if (outcome.status !== "ready")
        return { at: OVER, notice: notReset(outcome) }
      setResets((n) => n + 1)
      setSure(false)
      setAdding(null)
      return {
        at: OVER,
        notice: { role: "status", text: "Done. The earlier ones are refused." },
      }
    })

  const begin = (at: string) => {
    clear()
    setBack(null)
    setAdding(at)
  }
  const form = (at: string, title: string, start: NameDraft, fixed: boolean) =>
    view === undefined || adding !== at ? (
      saidAt(at)
    ) : (
      <div className="flex flex-col gap-2">
        <AccessCarried
          view={view}
          ends="This goes on until you end it or sign rules here."
          onSave={save}
          onEnded={(next) => {
            adopt({ status: "saved", view: next })
            say({ at, notice: savedNotice("tap") })
          }}
          onStale={(next) => adopt({ status: "stale", view: next })}
        />
        <NameForm
          view={view}
          title={title}
          start={start}
          fixed={fixed}
          busy={busy === at}
          locked={busy !== null}
          onSign={(group) => void add(at, view, group)}
          onCancel={() => {
            clear()
            setBack(at)
            setAdding(null)
          }}
        />
        {saidAt(at)}
      </div>
    )
  const rowForm = (person: HiddenPerson) =>
    form(
      rowId(person),
      `Always show ${person.name ?? person.address ?? person.standIn}`,
      { name: person.name ?? "", entry: person.address ?? "" },
      true
    )

  return (
    <div className="@container/names flex flex-col gap-5">
      <div className="grid gap-5 @3xl/names:grid-cols-2 @3xl/names:gap-8">
        <Group title="Always shown">
          {access.status === "loading" ? (
            <LoadingRows label="Loading whose name always shows…" rows={2} />
          ) : view === undefined ? (
            <ReadProblem
              text={
                access.status === "unreachable"
                  ? UNREACHABLE
                  : "The access rules could not be read."
              }
              onRetry={retry}
            />
          ) : !canAdd ? (
            <>
              <ProblemLine>
                eido could not check your access rules, so nothing leaves your
                Mac. Sign them again first.
              </ProblemLine>
              <div className="-mx-3">
                <OpenButton kind="access">Who gets what</OpenButton>
              </div>
            </>
          ) : (
            <>
              <ShownNames
                rules={view.rules}
                size={size}
                params={opens}
                needsPasskey={needsPasskey}
                busy={busy}
                back={back === SHOWN}
                onHide={(group) => hide(view, group)}
                {...(adding === SHOWN ? {} : { onAdd: () => begin(SHOWN) })}
              />
              {form(SHOWN, "Add someone", { name: "", entry: "" }, false)}
            </>
          )}
        </Group>
        <Group
          title="Stand-ins"
          action={
            <InfoTip label="About stand-ins">
              {`Where a rule hides people, ${READERS} gets a stand-in, always the same one for one address. In what you approve, eido puts the real person back.`}
            </InfoTip>
          }
        >
          {found.status === "ready" && !found.view.readable ? (
            <ReadProblem
              text="The keychain on your Mac is locked, so nobody can be looked up. Unlock your Mac, then try again. If that doesn't help, start over below."
              onRetry={retry}
            />
          ) : (
            <>
              <NameSearch key={resets} find={find} onFind={setFind} />
              {found.status === "loading" ? (
                <LoadingRows label="Loading the stand-ins…" rows={3} />
              ) : found.status !== "ready" ? (
                <ReadProblem
                  text={
                    found.status === "unreachable"
                      ? UNREACHABLE
                      : "The stand-ins could not be read."
                  }
                  onRetry={retry}
                />
              ) : (
                <HiddenNames
                  found={found.view}
                  find={find}
                  {...(view !== undefined && canAdd
                    ? { rules: view.rules }
                    : {})}
                  size={size}
                  params={opens}
                  busy={busy !== null}
                  adding={adding}
                  back={back}
                  renderForm={rowForm}
                  onAdd={(person) => begin(rowId(person))}
                />
              )}
            </>
          )}
        </Group>
      </div>
      {found.status === "ready" ? (
        <Group title="New stand-ins">
          <StartOver
            sure={sure}
            busy={busy === OVER}
            locked={busy !== null}
            onSure={(next) => {
              clear()
              setSure(next)
            }}
            onConfirm={over}
          />
          {saidAt(OVER)}
        </Group>
      ) : null}
    </div>
  )
}

/** The card for one lookup: a link to another starts it anew. */
export default function NamesCard({ params, size }: ThingProps) {
  return <Names key={params["find"] ?? ""} params={params} size={size} />
}
