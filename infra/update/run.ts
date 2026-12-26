// The update itself (ADR 0025), as steps over a Mac that is passed in (effects.ts has the real
// one). Four rules hold wherever it is cut off:
// - The journal says what is about to happen before it happens, so the next run knows the worst.
// - `current` and the databases belong together before anything is started. Until the new version
//   passed its trial that is the version before with the databases as they were copied.
// - Nothing is put back once the version that owns the databases may have decided something in them.
// - The version `current` names is never removed or made again: it may be all that can start.
import { waitAwake } from "./awake.ts"
import { isFull } from "./files.ts"
import { parseHistory, type History } from "./history.ts"
import {
  parseJournal,
  retryAfter,
  type DatabaseState,
  type DatabaseStates,
  type Journal,
  type Phase,
  type UpdateLast,
  type WayBack,
  type Why,
} from "./journal.ts"

export type Mac = {
  now: () => number
  sleep: (ms: number) => Promise<void>
  /** When this Mac last started (epoch ms). */
  bootedAt: () => number
  /** Aborted when the person asked to stop; only getting and building listen. */
  signal: AbortSignal
  out: (line: string) => void
  /** Held until the process ends or the returned function runs; undefined while another holds it. */
  lock: () => (() => void) | undefined
  /** Keeps the Mac from idle sleep while this process lives. */
  keepAwake: () => void
  journal: {
    read: () => string | undefined
    write: (journal: Journal) => void
    remove: () => void
  }
  history: {
    read: () => string | undefined
    write: (history: History) => void
  }
  /** The version `current` names. */
  current: () => string | undefined
  /** Points `current` at a version in one step, or removes it. */
  setCurrent: (commit: string | undefined) => void
  /** Too little room for a version and a copy of the databases. */
  diskFull: () => boolean
  /** Asks GitHub again about an offered commit; why it may not be installed any more. */
  withdrawn: (journal: Journal) => Promise<History["lookProblem"]>
  /** Brings what the journal names out of its checkout; false when it cannot. */
  fetch: (journal: Journal) => Promise<boolean>
  /** Whether a version can be tried and gone back from, that is, knows this kind of update. */
  updatable: (commit: string) => Promise<boolean>
  /** Whether the version's directory is complete, and built with the web settings as they are. */
  built: (commit: string) => Promise<boolean>
  /**
   * Whether it was built to its end and still has what a start needs, whatever the web settings
   * were then: it can be gone back to.
   */
  whole: (commit: string) => boolean
  /** Whether it has what a start needs; its own start then builds what a cut left unfinished. */
  startable: (commit: string) => boolean
  /**
   * Makes the version's directory: exactly its commit, its dependencies and its build. Refuses the
   * version `current` names.
   */
  add: (commit: string) => Promise<void>
  build: (commit: string) => Promise<void>
  removeVersion: (commit: string) => Promise<void>
  /**
   * The new version's own checks before a start: what is wrong, and where it keeps its databases,
   * by name, because it may have one that this version does not know.
   */
  checkStart: (commit: string) => Promise<{
    problem?: string
    databases: Readonly<Record<string, string>>
  }>
  /** Whether the owner stopped eido, which is not the same as a crash. */
  stoppedByOwner: () => Promise<boolean>
  /**
   * Unloads the login agent, and makes sure that what launchd would start at the next login is code
   * that knows to finish an update first: a version from before this one does not.
   */
  unloadAgent: () => Promise<void>
  /** Stops web, core and the gate, whoever started them, and any of them that has a database open. */
  stopStack: (databases: readonly string[]) => Promise<void>
  /** Who still listens on eido's ports. */
  portsInUse: () => Promise<string[]>
  /** Who still has one of the databases at these paths open. */
  openElsewhere: (databases: readonly string[]) => Promise<string[]>
  /** Where this version keeps its databases, by name (`DATABASES`). */
  databases: () => Readonly<Record<string, string>>
  databaseState: (path: string) => DatabaseState
  /** Whether the audit log at `path` holds nothing after `head` but what eido writes by itself. */
  nothingDecided: (path: string, head: string | undefined) => boolean
  saveDatabase: (path: string, id: string, name: string) => void
  restoreDatabase: (was: DatabaseState, id: string, name: string) => void
  /** Runs the new version's trial to its end; what went wrong, or undefined. */
  trial: (commit: string) => Promise<Why | undefined>
  /** Points the login agent at `current` and loads it, or starts eido without one. */
  startStack: (commit: string) => Promise<void>
  /**
   * Loads the login agent unless it is loaded, so that its supervisor tries again (`turnOf`), and
   * whether it is loaded now. Without one nobody but the runner itself goes on.
   */
  loadAgent: () => Promise<boolean>
  /**
   * Whether gate, core and web of exactly this version answer. `verified` asks for the gate's
   * checkpoint too, which a version has to hold to stay; one that ran before is taken as it was.
   */
  answers: (commit: string, verified: boolean) => Promise<boolean>
  /** Which part of the version that was just started has died; undefined while none has. */
  died: () => Promise<string | undefined>
  /** Removes the copies of the databases that the history does not name. */
  forgetCopies: (history: History) => void
  /** Points the model's and the backup's agents at `current`. Never fails an update. */
  repointAgents: (journal: Journal) => Promise<void>
  /** Removes versions the history no longer keeps. */
  clean: (history: History) => Promise<void>
}

/** A failure with a plain reason; anything else that is thrown counts as unknown. */
export class UpdateFailure extends Error {
  readonly why: Why
  constructor(why: Why, message: string) {
    super(message)
    this.name = "UpdateFailure"
    this.why = why
  }
}

export const whyOf = (error: unknown): Why => {
  if (error instanceof UpdateFailure) return error.why
  return isFull(error) ||
    /database or disk is full|No space left/i.test(String(error))
    ? "disk_full"
    : "unknown"
}
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const PHASE: Record<Phase, string> = {
  getting: "getting the new version",
  building: "building it; eido keeps running",
  stopping: "stopping eido",
  copying: "copying the databases",
  trying: "trying the new version on them",
  starting: "it works; starting it",
  "going-back": "going back to the version before",
}

const PORTS_MS = 20_000
/** Checks, serve routes and three starts; launchd starts it again meanwhile when one fails. */
export const ANSWER_LIMIT_MS = 4 * 60_000
const POLL_MS = 500

export type Outcome = UpdateLast["result"] | "waiting"

/**
 * Whether the owner took something out of sight since the trial (`hidden`), or did something else
 * that the gate's log does not know of (`did`). The first would come back with the copy without a
 * word. The second is gone with it, and the end of the update says so.
 */
const didSince = (
  what: "hidden" | "did",
  tried: DatabaseStates,
  now: DatabaseStates
): boolean =>
  Object.entries(tried).some(
    ([name, was]) => was[what] !== undefined && was[what] !== now[name]?.[what]
  )

/**
 * The part after `trying` that decides over the databases, on its own so it can be read alone.
 * `decided`: the owner or eido decided something since the trial, which going back would forget.
 */
function wayBackFromLive(
  copied: DatabaseStates,
  now: DatabaseStates,
  decided: boolean
): "keep" | "restore" | "stay" {
  // The version before can read them as they are, with all that was written since.
  if (
    Object.entries(copied).every(
      ([name, was]) =>
        was.schema === now[name]?.schema && was.there === now[name].there
    )
  )
    return "keep"
  return decided ? "stay" : "restore"
}

export function createRun(mac: Mac) {
  const history = (): History => parseHistory(mac.history.read())
  /** What the databases at `paths` hold now. */
  const statesAt = (
    paths: Readonly<Record<string, string>>
  ): DatabaseStates => {
    const { gate, ...others } = Object.fromEntries(
      Object.entries(paths).map(([name, path]) => [
        name,
        mac.databaseState(path),
      ])
    )
    if (gate === undefined) throw new Error("no gate database")
    return { gate, ...others }
  }
  /** The same databases again: the ones that were copied, where they were copied from. */
  const statesOf = (copied: DatabaseStates): DatabaseStates =>
    statesAt(
      Object.fromEntries(
        Object.entries(copied).map(([name, { path }]) => [name, path])
      )
    )
  /** Writes the journal first; what it says is about to happen may then happen. */
  const enter = (journal: Journal, phase: Phase): Journal => {
    const next = { ...journal, phase }
    mac.journal.write(next)
    mac.out(`update: ${PHASE[phase]}`)
    return next
  }

  /** The history first, then the journal: a cut between the two leaves an ended update, not a new one. */
  async function end(
    journal: Journal,
    result: UpdateLast["result"],
    why?: Why
  ): Promise<Outcome> {
    const at = mac.now()
    const before = history()
    // A version eido went back from stays known, so the owner can ask for it again at once.
    // One that never got as far as its trial has not been shown not to work.
    const left = result !== "installed" && mac.current() !== journal.commit
    if (result !== "went_back") delete before.found
    if (result === "installed") delete before.wentBack
    if (result !== "nothing_changed") delete before.again
    const last: UpdateLast = {
      from: journal.from ?? journal.commit,
      commit: journal.commit,
      result,
      ...(why === undefined ? {} : { why }),
      ...(journal.back?.lost === true ? { lost: true } : {}),
      at: new Date(at).toISOString(),
      news: journal.news,
      seen: false,
    }
    const next: History = {
      ...before,
      last,
      ended: journal.id,
      ...(result === "installed"
        ? { installed: { commit: journal.commit, at } }
        : {}),
      ...(left && result !== "nothing_changed" && journal.copied !== undefined
        ? { wentBack: journal.commit }
        : {}),
      kept:
        (result === "installed" || result === "stuck") &&
        journal.from !== undefined &&
        journal.from !== journal.commit
          ? [
              {
                commit: journal.from,
                at,
                // Whoever repairs an update that is stuck may need the databases from before it.
                ...(result === "stuck" ? { backup: journal.id } : {}),
              },
            ]
          : before.kept,
    }
    mac.history.write(next)
    return await tidy(journal, next, result)
  }

  /**
   * What is left once the end is written; safe to do again, and done again after a cut (`tidied`).
   * The copies go first: they hold things the owner may delete the next moment.
   */
  async function tidy(
    journal: Journal,
    ended: History,
    result: UpdateLast["result"]
  ): Promise<Outcome> {
    for (const step of [
      () => mac.forgetCopies(ended),
      () => (result === "installed" ? mac.repointAgents(journal) : undefined),
      () => mac.clean(ended),
      // launchd can have refused it a moment ago, and then eido was started without it.
      () => (result === "nothing_changed" ? undefined : mac.loadAgent()),
    ])
      await quietly(step)
    mac.journal.remove()
    return result
  }

  /** Where the databases of an update are: as they were copied, else where this version has them. */
  const pathsOf = ({ copied }: Journal): string[] =>
    copied === undefined
      ? Object.values(mac.databases())
      : Object.values(copied).map(({ path }) => path)

  /** Nothing may have a database open that is replaced: it would go on with the file that is gone. */
  async function letGo(journal: Journal): Promise<void> {
    const paths = pathsOf(journal)
    let open: string[] = []
    const free = await waitAwake(mac, PORTS_MS, POLL_MS, async () => {
      open = await mac.openElsewhere(paths)
      if (open.length === 0) return true
      // One that was only just being started when the others were stopped.
      await mac.stopStack(paths)
      return false
    })
    if (!free)
      throw new UpdateFailure("unknown", `still in use: ${open.join("; ")}`)
  }

  /** The login agent runs code that waits for this update, and starts nothing before its end. */
  let held = false

  /**
   * Stops eido. The login agent is loaded again at once: its supervisor waits (turn.ts), and goes on
   * with the update should this runner and its parent be gone.
   */
  async function stopEverything(
    journal: Journal,
    strict: boolean
  ): Promise<void> {
    if (!held) await mac.unloadAgent()
    await mac.stopStack(pathsOf(journal))
    // Once the new version may start, a login agent would start it while its databases are looked at.
    if (
      !held &&
      !(journal.phase === "starting" && mac.current() === journal.commit)
    ) {
      await quietly(() => mac.loadAgent())
      held = true
    }
    let busy: string[] = []
    const free = await waitAwake(mac, PORTS_MS, POLL_MS, async () => {
      busy = await mac.portsInUse()
      return busy.length === 0
    })
    if (free) return
    const message = `still in use: ${busy.join("; ")}`
    if (strict) throw new UpdateFailure("did_not_start", message)
    mac.out(`update: ${message}`)
  }

  /**
   * Points `current` at another version. The supervisor that waits is of the version before that, so
   * it goes first: it would take the end of its wait for its own turn.
   */
  async function switchTo(commit: string | undefined): Promise<void> {
    await mac.unloadAgent()
    held = false
    mac.setCurrent(commit)
  }

  /** Whether the new version works. One of its parts dying is an answer too: it would again. */
  async function worksLive(commit: string): Promise<boolean> {
    let deaths = 0
    let works = false
    await waitAwake(mac, ANSWER_LIMIT_MS, POLL_MS, async () => {
      works = await mac.answers(commit, true)
      if (works) return true
      const dead = await mac.died()
      deaths = dead === undefined ? 0 : deaths + 1
      // Twice in a row: a part that is being stopped is gone a moment before its record is.
      if (deaths < 2) return false
      mac.out(`update: ${dead ?? "a part"} stopped right after it started`)
      return true
    })
    if (works) return true
    if (deaths >= 2)
      throw new UpdateFailure(
        "did_not_start",
        "the new version does not stay up"
      )
    return false
  }

  /** Removes the new version's directory, unless it is the one that runs or is gone back to. */
  async function dropNew({ commit, from }: Journal): Promise<void> {
    if (commit !== from && commit !== mac.current())
      await mac.removeVersion(commit)
  }

  /** Getting and building: the version that runs is not touched, so any failure ends here. */
  async function giveUp(journal: Journal, why?: Why): Promise<Outcome> {
    await dropNew(journal)
    return await end(journal, "nothing_changed", why)
  }

  async function install(started: Journal): Promise<Outcome> {
    let journal = enter(started, "getting")
    let databases = mac.databases()
    // Asked for from a terminal while eido was stopped: then the update is the owner's later word.
    const stoppedBefore = await mac.stoppedByOwner()
    try {
      if (mac.diskFull())
        throw new UpdateFailure("disk_full", "too little free space")
      const problem = await mac.withdrawn(journal)
      if (problem !== undefined) {
        mac.history.write({ ...history(), lookProblem: problem })
        throw new UpdateFailure(
          "download_failed",
          `this version is not offered any more: ${problem}`
        )
      }
      if (!(await mac.fetch(journal)))
        throw new UpdateFailure(
          "download_failed",
          "could not fetch the version"
        )
      if (!(await mac.updatable(journal.commit)))
        throw new UpdateFailure(
          "build_failed",
          "this version is from before updates could be tried and undone"
        )
      if (!(await mac.built(journal.commit))) await mac.add(journal.commit)
      journal = enter(journal, "building")
      if (!(await mac.built(journal.commit))) await mac.build(journal.commit)
      await prepareWayBack(journal)
      const start = await mac.checkStart(journal.commit)
      if (start.problem !== undefined)
        throw new UpdateFailure("did_not_start", start.problem)
      databases = { ...databases, ...start.databases }
      if (!stoppedBefore && (await mac.stoppedByOwner()))
        throw new UpdateFailure(
          "stopped",
          "eido was stopped meanwhile, so the update stops too"
        )
    } catch (error) {
      mac.out(`update: ${messageOf(error)}`)
      return await giveUp(
        journal,
        mac.signal.aborted ? "stopped" : whyOf(error)
      )
    }
    if (mac.signal.aborted) return await giveUp(journal, "stopped")
    return await replace(journal, databases)
  }

  /**
   * The version before, whole in a directory of its own. What `current` names runs, or ran until
   * now, and is taken as it is: making it again would first remove the only version that starts.
   */
  async function makeReady({ from }: Journal): Promise<void> {
    if (from === undefined || from === mac.current() || mac.whole(from)) return
    await mac.add(from)
    await mac.build(from)
  }

  /**
   * The same when it is about to be started. It may have lost files that a start needs while it ran;
   * then it cannot start as it is, and is made again. `current` names the new version meanwhile, so
   * that a login finds code that goes on with this. Nothing starts before the end of it (`ready`).
   */
  async function makeStartable(journal: Journal): Promise<void> {
    if (isBroken(journal)) {
      mac.out("update: the version before lacks files; making it again")
      mac.setCurrent(journal.commit)
    }
    await makeReady(journal)
  }

  /** `current` names the version before, which cannot start, and the new one can take its place. */
  const isBroken = ({ from, commit }: Journal): boolean =>
    from !== undefined &&
    from === mac.current() &&
    from !== commit &&
    !mac.startable(from) &&
    mac.whole(commit)

  /**
   * On the first update the version that runs has no directory of its own yet. It is made while it
   * still runs, so going back takes no longer than going forward. Without it nothing is stopped: a
   * new version that fails would leave this Mac with none.
   */
  async function prepareWayBack(journal: Journal): Promise<void> {
    try {
      await makeReady(journal)
    } catch (error) {
      mac.out(
        "update: the version before could not be made ready to go back to"
      )
      throw error
    }
    if (journal.from === mac.current() && !mac.startable(mac.current() ?? ""))
      mac.out(
        "update: the version that runs lacks files, so it could not start again; it is made again if the new one does not work"
      )
  }

  async function replace(
    built: Journal,
    databases: Readonly<Record<string, string>>
  ): Promise<Outcome> {
    let journal = enter(built, "stopping")
    try {
      await stopEverything(journal, true)
      journal = enter(journal, "copying")
      const copied = statesAt(databases)
      for (const [name, { path }] of Object.entries(copied))
        mac.saveDatabase(path, journal.id, name)
      journal = enter({ ...journal, copied }, "trying")
      const failed = await mac.trial(journal.commit)
      await mac.stopStack(pathsOf(journal))
      if (failed !== undefined)
        throw new UpdateFailure(
          failed,
          "the new version did not pass its trial"
        )
      const tried = statesOf(copied)
      await stopEverything(journal, true)
      journal = enter({ ...journal, tried, committed: true }, "starting")
    } catch (error) {
      mac.out(`update: ${messageOf(error)}`)
      return await goBack(journal, {
        why: whyOf(error),
        restore: journal.phase === "trying",
      })
    }
    return await goLive(journal)
  }

  async function goLive(journal: Journal): Promise<Outcome> {
    let why: Why = "did_not_answer"
    let works = false
    try {
      await switchTo(journal.commit)
      await mac.startStack(journal.commit)
      works = await worksLive(journal.commit)
    } catch (error) {
      why = whyOf(error)
      mac.out(`update: ${messageOf(error)}`)
    }
    // Outside the try: a version that works stays, also when its end cannot be written down yet.
    return works
      ? await end(journal, "installed")
      : await leaveLive(journal, why)
  }

  /** The new version went live and does not work. Its own databases decide what is possible. */
  async function leaveLive(journal: Journal, why: Why): Promise<Outcome> {
    const { copied, tried } = journal
    let way: ReturnType<typeof wayBackFromLive> = "stay"
    let lost = false
    try {
      await stopEverything(journal, false)
      if (copied !== undefined && tried !== undefined) {
        const now = statesOf(copied)
        way = wayBackFromLive(
          copied,
          now,
          !mac.nothingDecided(tried.gate.path, tried.gate.head) ||
            didSince("hidden", tried, now)
        )
        lost = way === "restore" && didSince("did", tried, now)
      }
    } catch (error) {
      mac.out(`update: ${messageOf(error)}`)
    }
    if (way !== "stay")
      return await goBack(journal, {
        why,
        restore: way === "restore",
        ...(lost ? { lost } : {}),
      })
    // Something was approved, sent, signed or hidden since, and only the new version can read it.
    try {
      await mac.startStack(journal.commit)
    } catch (error) {
      mac.out(`update: ${messageOf(error)}`)
    }
    return await end(journal, "stuck", why)
  }

  /**
   * One step of going back, which can be done twice. When the disk is full the new version's own
   * files are what fills it, and nothing needs that version now, so it gives up its room first. One
   * that the version before is made again from (`makeStartable`) stays, and that one goes.
   */
  async function withRoom<T>(
    journal: Journal,
    step: () => T | Promise<T>
  ): Promise<T> {
    try {
      return await step()
    } catch (error) {
      if (whyOf(error) !== "disk_full") throw error
      const { from } = journal
      if (from !== undefined && isBroken(journal)) {
        mac.out("update: the disk is full; removing the version before first")
        mac.setCurrent(journal.commit)
        await mac.removeVersion(from)
      } else {
        mac.out("update: the disk is full; removing the new version first")
        await dropNew(journal)
      }
      return await step()
    }
  }

  async function goBack(from: Journal, back: WayBack): Promise<Outcome> {
    let journal = await withRoom(from, () =>
      enter({ ...from, back }, "going-back")
    )
    let way = back
    const note = (change: Partial<WayBack>) => {
      way = { ...way, ...change }
      journal = { ...journal, back: way }
      mac.journal.write(journal)
    }
    const putBack = async () => {
      await makeStartable(journal)
      if (way.restore && way.restored !== true) {
        const { copied, id } = journal
        if (copied === undefined) throw new Error("there is no copy to restore")
        await letGo(journal)
        for (const [name, was] of Object.entries(copied)) {
          mac.restoreDatabase(was, id, name)
          const now = mac.databaseState(was.path)
          if (now.schema !== was.schema || now.head !== was.head)
            throw new UpdateFailure(
              "database_failed",
              `the ${name} database is not as it was copied`
            )
        }
      }
      note({ restored: true })
      await switchTo(journal.from)
      note({ ready: true })
    }
    // What does not stop now is found again before a database is put back (`letGo`).
    await quietly(() => withRoom(journal, () => stopEverything(journal, false)))
    try {
      await withRoom(journal, putBack)
    } catch (error) {
      mac.out(`update: could not go back yet: ${messageOf(error)}`)
      const tries = (way.tries ?? 0) + 1
      note({ tries, retryAt: mac.now() + retryAfter(tries) })
      // Nothing may start now; the login agent is loaded so that it tries again by itself.
      mac.history.write({
        ...history(),
        last: stuckFor(journal, way.why),
      })
      await quietly(() => mac.loadAgent())
      return "waiting"
    }
    if (journal.from === undefined) {
      // Nothing ran before and nothing runs now; the databases are as they were.
      return await end(journal, "nothing_changed", way.why)
    }
    let answered = false
    try {
      // The start needs room as well, and what starts eido is another process, which no step here
      // hears failing. The new version is not needed any more, so its files make that room.
      if (mac.diskFull()) await quietly(() => dropNew(journal))
      await mac.startStack(journal.from)
      const { from: before } = journal
      answered = await waitAwake(mac, ANSWER_LIMIT_MS, POLL_MS, () =>
        mac.answers(before, false)
      )
    } catch (error) {
      mac.out(`update: ${messageOf(error)}`)
    }
    return await end(journal, answered ? "went_back" : "stuck", way.why)
  }

  const stuckFor = (journal: Journal, why: Why): UpdateLast => ({
    from: journal.from ?? journal.commit,
    commit: journal.commit,
    result: "stuck",
    why,
    at: new Date(mac.now()).toISOString(),
    news: journal.news,
    seen: false,
  })

  async function quietly(step: () => unknown): Promise<void> {
    try {
      await step()
    } catch (error) {
      mac.out(`update: ${messageOf(error)}`)
    }
  }

  /** Goes on with an update whose runner is gone. */
  async function recover(journal: Journal): Promise<Outcome> {
    mac.out(`update: it was cut off while ${journal.phase}`)
    const why: Why =
      mac.bootedAt() > journal.startedAt ? "mac_restarted" : "unknown"
    switch (journal.phase) {
      case "getting":
      case "building":
        return await giveUp(journal, why)
      case "stopping":
      case "copying":
        return await goBack(journal, { why, restore: false })
      case "trying":
        return await goBack(journal, { why, restore: true })
      case "starting":
        if (await mac.answers(journal.commit, true))
          return await end(journal, "installed")
        await quietly(() => stopEverything(journal, false))
        return await goLive(journal)
      case "going-back":
        return await goBack(journal, journal.back ?? { why, restore: false })
    }
  }

  /**
   * Runs the update the journal names, or finishes one that was cut off. `fresh` is given once, by
   * whoever wrote the journal. Undefined when there is nothing to do or another runner is at it.
   */
  return async (fresh: boolean): Promise<Outcome | undefined> => {
    const release = mac.lock()
    if (release === undefined) return undefined
    try {
      const text = mac.journal.read()
      if (text === undefined) return undefined
      const journal = parseJournal(text)
      const known = history()
      if (known.ended === journal.id && known.last !== undefined)
        return await tidy(journal, known, known.last.result)
      mac.keepAwake()
      return fresh && journal.phase === "getting"
        ? await install(journal)
        : await recover(journal)
    } finally {
      release()
    }
  }
}
