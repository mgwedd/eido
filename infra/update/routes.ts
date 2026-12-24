// The supervisor's update routes (ADR 0024) and its once-a-minute turn:
//   GET  /update        what runs, what can be approved, the update that runs, how the last one ended
//   POST /update/look   asks GitHub now; the answer comes with GET /update
//   POST /update/start  installs exactly what the owner signed
//   POST /update/seen   the owner has read how the last one ended
// The gate relays them, but this trusts only the owner's signature, which it checks against the key
// in the gate's own database. Nothing here runs an update: that is the runner's process (runner.ts).
import {
  validateStackUpdateStart,
  type StackError,
  type StackUpdate,
} from "@eido/schemas"

import type { Env, Plane, Platform } from "../stack/config.ts"
import { meetsEngines } from "../stack/facts/mac.ts"
import type { Ask } from "./checks.ts"
import type { History } from "./history.ts"
import { runView, type Journal } from "./journal.ts"
import { describe as describeVersion, type StepDone } from "./notes.ts"
import {
  checkApproval,
  createOffers,
  findNewer,
  type Credential,
} from "./offer.ts"
import type { Source } from "./source.ts"
import type { UpdateState } from "./state.ts"
import { newJournal } from "./terminal.ts"

export type Reply = { status: number; body: unknown }

export type UpdateRouteDeps = {
  platform: Platform
  now: () => number
  /** The environment with stack.env applied, read again each time. */
  env: () => Env
  plane: () => Plane
  state: () => UpdateState
  /** The version that runs, installed or not. */
  running: () => string | undefined
  agentLoaded: () => Promise<boolean>
  nodeVersion: string
  diskFull: () => boolean
  source: Source
  ask: Ask
  /** What the owner did in the guided setup. */
  stepsDone: () => StepDone[]
  webAuthn: () => Promise<{ rpId: string; origin: string }>
  credential: (id: string) => Credential | undefined
  writeHistory: (history: History) => void
  /** False when a journal is there already. */
  createJournal: (journal: Journal) => boolean
  startRunner: (fresh: boolean) => void
  /** Where this code runs from when that is not an installed version. */
  checkout: string | undefined
  log: (line: string) => void
}

const DAY_MS = 24 * 60 * 60_000
/** After a look that got no answer, such as one made offline. */
const AGAIN_MS = 60 * 60_000

const refuse = (
  status: number,
  error: StackError["error"],
  message: string
): Reply => ({ status, body: { error, message } satisfies StackError })

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export function createUpdateRoutes(deps: UpdateRouteDeps) {
  const offers = createOffers(deps.now)
  let looking: Promise<void> | undefined
  let triedAt: number | undefined

  /** Why this Mac cannot update from the app, with what is known of the version it would get. */
  async function blocked(
    node: string | undefined
  ): Promise<StackUpdate["blocked"]> {
    if (deps.platform === "win32") return "unsupported"
    if (deps.plane() === "split") return "split_plane"
    if (!(await deps.agentLoaded())) return "no_login_agent"
    if (deps.running() === undefined) return "no_running_version"
    if (node !== undefined && meetsEngines(deps.nodeVersion, node) !== true)
      return "newer_node_needed"
    return deps.diskFull() ? "disk_full" : undefined
  }

  async function view(): Promise<StackUpdate> {
    const { history, journal } = deps.state()
    const running = deps.running()
    const found = history.found?.from === running ? history.found : undefined
    const block = await blocked(found?.node)
    const installed = history.installed
    return {
      ...(running === undefined
        ? {}
        : {
            running: {
              commit: running,
              ...(installed?.commit === running
                ? { since: new Date(installed.at).toISOString() }
                : {}),
            },
          }),
      daily: deps.env()["EIDO_UPDATE_CHECK"] === "1",
      looking: looking !== undefined,
      ...(history.lookedAt === undefined
        ? {}
        : { lookedAt: new Date(history.lookedAt).toISOString() }),
      ...(history.lookProblem === undefined
        ? {}
        : { lookProblem: history.lookProblem }),
      ...(block === undefined ? {} : { blocked: block }),
      ...(found === undefined || block !== undefined || journal !== undefined
        ? {}
        : { offer: offers.for(found) }),
      ...(journal === undefined ? {} : { run: runView(journal) }),
      ...(history.last === undefined ? {} : { last: history.last }),
    }
  }

  async function lookNow(running: string): Promise<void> {
    const looked = await findNewer(deps.source, deps.ask, running)
    const found =
      looked.kind === "found"
        ? {
            ...(await describeVersion(deps.source, running, looked.commit, {
              done: deps.stepsDone(),
              install: { platform: deps.platform, plane: deps.plane() },
            })),
            testsNotRun: looked.testsNotRun,
          }
        : undefined
    const { history, journal } = deps.state()
    // The runner writes the history now, and what was found is being installed or out of date.
    if (journal !== undefined) return
    const { found: before, ...rest } = history
    delete rest.lookProblem
    if (looked.kind === "problem") {
      const unanswered =
        looked.problem === "offline" || looked.problem === "github_refused"
      deps.writeHistory({
        ...rest,
        lookProblem: looked.problem,
        // Without an answer what was found before still stands; it is asked about again anyway.
        ...(unanswered
          ? before === undefined
            ? {}
            : { found: before }
          : { lookedAt: deps.now() }),
      })
      return
    }
    deps.writeHistory({
      ...rest,
      lookedAt: deps.now(),
      ...(found === undefined ? {} : { found }),
    })
  }

  /** Starts a look unless one runs; why it cannot, or undefined. */
  function startLook(): Reply | undefined {
    if (looking !== undefined) return undefined
    if (deps.platform === "win32" || deps.plane() === "split")
      return refuse(501, "unsupported", "this Mac updates from the terminal")
    if (deps.state().journal !== undefined)
      return refuse(409, "busy", "an update is running")
    const running = deps.running()
    if (running === undefined)
      return refuse(409, "unavailable", "it is not known which version runs")
    triedAt = deps.now()
    looking = lookNow(running)
      .catch((error: unknown) => {
        deps.log(`update | the look failed: ${messageOf(error)}`)
      })
      .finally(() => {
        looking = undefined
      })
    return undefined
  }

  async function start(text: string): Promise<Reply> {
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return refuse(400, "invalid_body", "the body is not JSON")
    }
    const checked = validateStackUpdateStart(body)
    if (!checked.ok)
      return refuse(400, "invalid_body", checked.errors.join("; "))
    const { history, journal } = deps.state()
    if (journal !== undefined || looking !== undefined)
      return refuse(409, "busy", "an update or a look for one is running")
    const offer = offers.standing(checked.value.payload)
    if (
      offer === undefined ||
      history.spent.includes(offer.id) ||
      offer.from !== deps.running()
    )
      return refuse(404, "not_found", "this update is not offered now")
    const block = await blocked(history.found?.node)
    if (block !== undefined)
      return refuse(501, "unsupported", `not from here: ${block}`)
    const approval = checkApproval(
      checked.value,
      offer,
      await deps.webAuthn(),
      deps.credential(checked.value.assertion.credentialId)
    )
    if (!approval.ok) {
      deps.log(`update | approval refused: ${approval.reason}`)
      return refuse(403, "invalid_body", "the approval was refused")
    }
    // Used up on the disk before anything starts. The waits above let another request in, so what
    // stands is asked once more; from here to the journal nothing else can run.
    if (offers.standing(checked.value.payload) !== offer)
      return refuse(404, "not_found", "this update is not offered now")
    const now = deps.state().history
    offers.clear()
    deps.writeHistory({ ...now, spent: [...now.spent, offer.id] })
    const { checkout } = deps
    const created = deps.createJournal(
      newJournal({
        kind: "app",
        from: offer.from,
        commit: offer.commit,
        ...(checkout === undefined ? {} : { checkout }),
        startedAt: deps.now(),
        news: offer.news,
      })
    )
    if (!created) return refuse(409, "busy", "an update is running")
    deps.startRunner(true)
    deps.log(`update | approved: ${offer.from} to ${offer.commit}`)
    return { status: 202, body: await view() }
  }

  return {
    /** The reply to an update route, or undefined for any other. */
    async handle(
      method: string,
      path: string,
      body: string
    ): Promise<Reply | undefined> {
      switch (`${method} ${path}`) {
        case "GET /update":
          return { status: 200, body: await view() }
        case "POST /update/look":
          return startLook() ?? { status: 202, body: await view() }
        case "POST /update/start":
          return await start(body)
        case "POST /update/seen": {
          const { history, journal } = deps.state()
          if (journal === undefined && history.last?.seen === false)
            deps.writeHistory({
              ...history,
              last: { ...history.last, seen: true },
            })
          return { status: 200, body: await view() }
        }
        default:
          return undefined
      }
    },
    view,
    /** Once a minute: finishes an update that was cut off, and looks once a day when that is on. */
    tick(): void {
      const { turn, history, journal } = deps.state()
      if (turn === "recover") {
        deps.log("update | an update was cut off; finishing it")
        deps.startRunner(false)
        return
      }
      if (journal !== undefined || deps.env()["EIDO_UPDATE_CHECK"] !== "1")
        return
      const past = (at: number | undefined, ms: number): boolean => {
        const age = at === undefined ? Infinity : deps.now() - at
        // A clock set back leaves a time in the future, which counts as old.
        return age < 0 || age >= ms
      }
      if (past(history.lookedAt, DAY_MS) && past(triedAt, AGAIN_MS)) startLook()
    },
    /** Resolves once the look that runs is done. */
    async settled(): Promise<void> {
      await looking
    },
  }
}
export type UpdateRoutes = ReturnType<typeof createUpdateRoutes>
