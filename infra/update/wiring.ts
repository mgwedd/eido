// Puts the update's parts together with this Mac: for the supervisor (routes.ts) and for
// `pnpm stack:update` (terminal.ts). The remote and GitHub's answers are left at their real ones
// except in the rehearsal, and no setting changes them.
import { spawn } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import {
  configFor,
  main as stackMain,
  readAgentState,
  resolveHost,
  withStackSettings,
  type Deps,
} from "../stack/cli.ts"
import { logDirOf, planeOf, stackDirOf } from "../stack/config.ts"
import type { Ask } from "./checks.ts"
import {
  askGitHub,
  checkoutOf,
  cleanVersions,
  databasePaths,
  NEEDED_BYTES,
  realSource,
  runningVersion,
} from "./effects.ts"
import { createWhole, makeApp, readText, writeWhole } from "./files.ts"
import { installedBin } from "./hand-over.ts"
import { formatHistory, type History } from "./history.ts"
import { formatJournal, type Journal } from "./journal.ts"
import { appLayout, type AppLayout } from "./layout.ts"
import type { StepDone } from "./notes.ts"
import type { Credential } from "./offer.ts"
import { createUpdateRoutes, type UpdateRoutes } from "./routes.ts"
import { logFrom, startRunner } from "./runner.ts"
import type { Remote } from "./source.ts"
import { readUpdateState } from "./state.ts"
import { terminalUpdate } from "./terminal.ts"
import { trial } from "./trial.ts"

/** What only the rehearsal passes. */
export type Rehearsal = { remote: Remote; ask: Ask; entry: string }

const layoutOf = (stack: Deps): AppLayout =>
  appLayout(
    stackDirOf(stack.platform, stack.env, stack.home),
    logDirOf(stack.platform, stack.env, stack.home)
  )

const runDirOf = (stack: Deps): string =>
  join(stackDirOf(stack.platform, stack.env, stack.home), "run")

/** The gate's row for the key that signed, read from its database without writing to it. */
export function readCredential(
  path: string,
  id: string
): Credential | undefined {
  if (!existsSync(path)) return undefined
  const db = new DatabaseSync(path, { readOnly: true, timeout: 1_000 })
  try {
    const row = db
      .prepare(
        "SELECT public_key, kind, revoked_at FROM credentials WHERE credential_id = ?"
      )
      .get(id)
    return row === undefined
      ? undefined
      : {
          publicKey: String(row["public_key"]),
          kind: row["kind"],
          revoked: row["revoked_at"] !== null,
        }
  } finally {
    db.close()
  }
}

/** What the owner did in the guided setup (`setup.json`); nothing when it cannot be read. */
export function readStepsDone(text: string | undefined): StepDone[] {
  let value: unknown
  try {
    value = JSON.parse(text ?? "")
  } catch {
    return []
  }
  const records: unknown =
    typeof value === "object" && value !== null && "records" in value
      ? value.records
      : undefined
  return Array.isArray(records)
    ? (records as unknown[]).flatMap((record) =>
        typeof record === "object" &&
        record !== null &&
        "step" in record &&
        "version" in record &&
        "state" in record &&
        typeof record.step === "string" &&
        typeof record.version === "number" &&
        typeof record.state === "string"
          ? [
              {
                step: record.step,
                version: record.version,
                state: record.state,
              },
            ]
          : []
      )
    : []
}

const createJournal =
  (layout: AppLayout) =>
  (journal: Journal): boolean => {
    makeApp(layout)
    return createWhole(layout.journal, formatJournal(journal))
  }

const start = (
  stack: Deps,
  layout: AppLayout,
  fresh: boolean,
  rehearsal?: Rehearsal
): number =>
  startRunner({
    repoRoot: stack.repoRoot,
    nodePath: stack.nodePath,
    layout,
    env: process.env,
    fresh,
    ...(rehearsal === undefined ? {} : { entry: rehearsal.entry }),
  })

export function supervisorUpdates(options: {
  stack: Deps
  uid: number
  log: (line: string) => void
  rehearsal?: Rehearsal
}): {
  routes: UpdateRoutes
  /** Starts the runner that finishes an update that was cut off. */
  recover: () => void
  /** Removes versions nothing needs any more; whether there were any. */
  clean: () => Promise<boolean>
} {
  const { stack, uid, log, rehearsal } = options
  const layout = layoutOf(stack)
  const now = () => stack.clock.now()
  /** The stack with stack.env as it is now. */
  const fresh = () => withStackSettings(stack)
  const state = () => readUpdateState(layout, uid, now())
  const source = realSource(layout, stack.env, rehearsal?.remote)
  const writeHistory = (history: History) => {
    makeApp(layout)
    writeWhole(layout.history, formatHistory(history))
  }
  const run = (isFresh: boolean) =>
    void start(stack, layout, isFresh, rehearsal)
  const checkout = checkoutOf(stack.repoRoot)
  return {
    routes: createUpdateRoutes({
      platform: stack.platform,
      now,
      env: () => fresh().env,
      plane: () => planeOf(fresh().env),
      state,
      running: () => runningVersion(layout, uid, runDirOf(stack)),
      agentLoaded: async () => {
        const agent = await readAgentState(stack)
        return agent.kind === "loaded" && agent.plist
      },
      nodeVersion: stack.nodeVersion,
      diskFull: () => {
        const free = stack.freeBytes(
          existsSync(layout.app) ? layout.app : stack.home
        )
        return free !== undefined && free < NEEDED_BYTES
      },
      source: {
        ...source,
        fetchMain: async (signal) => {
          makeApp(layout)
          return await source.fetchMain(signal)
        },
      },
      ask: rehearsal?.ask ?? askGitHub,
      stepsDone: () =>
        readStepsDone(
          readText(
            join(stackDirOf(stack.platform, stack.env, stack.home), "setup.json")
          )
        ),
      webAuthn: async () => {
        const settled = fresh()
        const gate = configFor(
          settled,
          "prod",
          await resolveHost(settled, true)
        ).processes.find((spec) => spec.name === "gate")
        return {
          rpId: gate?.env["EIDO_WEBAUTHN_RP_ID"] ?? "",
          origin: gate?.env["EIDO_WEBAUTHN_ORIGIN"] ?? "",
        }
      },
      credential: (id) =>
        readCredential(
          databasePaths(configFor(fresh(), "prod", "localhost")).gate,
          id
        ),
      writeHistory,
      createJournal: createJournal(layout),
      startRunner: run,
      checkout,
      log,
    }),
    recover: () => run(false),
    clean: async () => {
      const { history, journal } = state()
      return journal === undefined
        ? await cleanVersions(layout, uid, history, now(), () => source.prune())
        : false
    },
  }
}

/** `stack update [--older]` and `stack trial [--check]`, with the stack's effects as they are. */
export async function updateMain(
  argv: readonly string[],
  stack: Deps,
  rehearsal?: Rehearsal
): Promise<number> {
  const [command, ...args] = argv
  try {
    const settled = withStackSettings(stack)
    if (
      stack.platform === "win32" ||
      stack.uid === undefined ||
      planeOf(settled.env) === "split"
    )
      return await stackMain(["restart"], stack)
    const { uid } = stack
    const layout = layoutOf(stack)
    const state = () => readUpdateState(layout, uid, stack.clock.now())
    if (command === "trial")
      return await trial(
        { ...settled, journal: () => state().journal },
        args[0] === "--check"
      )
    const source = realSource(layout, stack.env, rehearsal?.remote)
    return await terminalUpdate(args, {
      repoRoot: stack.repoRoot,
      exec: stack.exec,
      now: stack.clock.now,
      sleep: stack.clock.sleep,
      state,
      running: () => runningVersion(layout, uid, runDirOf(stack)),
      source: {
        ...source,
        fetchFromCheckout: async (path, commits) => {
          makeApp(layout)
          return await source.fetchFromCheckout(path, commits)
        },
      },
      createJournal: createJournal(layout),
      startRunner: (fresh) => start(stack, layout, fresh, rehearsal),
      alive: (pid) => {
        try {
          process.kill(pid, 0)
          return true
        } catch {
          return false
        }
      },
      askToStop: (pid) => {
        try {
          process.kill(pid, "SIGTERM")
        } catch {
          // It has just ended.
        }
      },
      onInterrupt: (handler) => void process.on("SIGINT", handler),
      log: {
        size: () => (existsSync(layout.log) ? statSync(layout.log).size : 0),
        from: (offset) => logFrom(layout.log, offset),
      },
      restartInstalled: () => runInstalled(layout, stack, ["restart"]),
      write: (text) => void process.stdout.write(text),
      out: stack.out,
      err: stack.err,
    })
  } catch (error) {
    stack.err(`FAIL: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

/** Runs the installed version's bin.ts with this terminal; its exit code. */
export const runInstalled = (
  layout: AppLayout,
  stack: Pick<Deps, "nodePath">,
  argv: readonly string[]
): Promise<number> =>
  new Promise((resolve) => {
    const child = spawn(
      stack.nodePath,
      [
        "--disable-warning=ExperimentalWarning",
        installedBin(layout),
        ...argv,
      ],
      { stdio: "inherit" }
    )
    child.once("exit", (code) => resolve(code ?? 1))
    child.once("error", () => resolve(127))
  })
