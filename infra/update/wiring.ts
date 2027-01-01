// Puts the update's parts together with this Mac: for the supervisor (routes.ts) and for
// `pnpm stack:update` (terminal.ts).
import { spawn } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import {
  configFor,
  main as stackMain,
  readAgentState,
  resolveHost,
  sayFailure,
  withStackSettings,
  type Deps,
} from "../stack/cli.ts"
import { ownPath } from "../stack/agent.ts"
import { logDirOf, planeOf, stackDirOf } from "../stack/config.ts"
import {
  askGitHub,
  checkoutOf,
  cleanVersions,
  realSource,
  runningVersion,
  tooFull,
} from "./effects.ts"
import { databasePaths } from "./databases.ts"
import { createWhole, makeApp, readText, writeWhole } from "./files.ts"
import { installedBin } from "./hand-over.ts"
import { formatHistory, type History } from "./history.ts"
import { formatJournal, type Journal } from "./journal.ts"
import { appLayout, isCommit, versionOf, type AppLayout } from "./layout.ts"
import type { StepDone } from "./notes.ts"
import type { Credential } from "./offer.ts"
import { createUpdateRoutes, type UpdateRoutes } from "./routes.ts"
import { logFrom, startRunner } from "./runner.ts"
import { readUpdateState } from "./state.ts"
import { terminalUpdate } from "./terminal.ts"
import { trial } from "./trial.ts"
import { runnerRoot } from "./version.ts"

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

/**
 * The commit eido was started from, for the first update from an eido that did not write it down
 * yet: the one git's own log says this checkout was at when the gate started.
 */
export async function commitAtStart(
  stack: Pick<Deps, "exec" | "repoRoot">,
  pidFile: string
): Promise<string | undefined> {
  if (!existsSync(pidFile)) return undefined
  const at = statSync(pidFile).mtime.toISOString()
  const run = await stack.exec("git", [
    "-C",
    stack.repoRoot,
    "rev-parse",
    "--verify",
    "--quiet",
    `HEAD@{${at}}`,
  ])
  const commit = run.stdout.trim()
  return run.code === 0 && isCommit(commit) ? commit : undefined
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

const start = (stack: Deps, layout: AppLayout, fresh: boolean): number =>
  startRunner({
    repoRoot: runnerRoot(stack.repoRoot, layout.current),
    nodePath: stack.nodePath,
    layout,
    // `pnpm stack:update` puts the checkout's own commands first on it.
    env: { ...process.env, PATH: ownPath(stack.env["PATH"]) },
    fresh,
  })

export function supervisorUpdates(options: {
  stack: Deps
  uid: number
  log: (line: string) => void
}): {
  routes: UpdateRoutes
  /** Starts the runner that finishes an update that was cut off. */
  recover: () => void
  /** Whether this code is the version that is installed, or a checkout while none is. */
  isCurrent: () => boolean
  /** Removes versions nothing needs any more; whether there were any. */
  clean: () => Promise<boolean>
} {
  const { stack, uid, log } = options
  const layout = layoutOf(stack)
  const now = () => stack.clock.now()
  /** The stack with stack.env as it is now. */
  const fresh = () => withStackSettings(stack)
  const state = () => readUpdateState(layout, uid, now())
  const source = realSource(layout, stack.env)
  const writeHistory = (history: History) => {
    makeApp(layout)
    writeWhole(layout.history, formatHistory(history))
  }
  const run = (isFresh: boolean) => void start(stack, layout, isFresh)
  const checkout = checkoutOf(stack.repoRoot)
  return {
    routes: createUpdateRoutes({
      platform: stack.platform,
      now,
      sleep: stack.clock.sleep,
      env: () => fresh().env,
      plane: () => planeOf(fresh().env),
      state,
      running: () => runningVersion(layout, uid, runDirOf(stack)),
      agentLoaded: async () => {
        const agent = await readAgentState(stack)
        return agent.kind === "loaded" && agent.plist
      },
      nodeVersion: stack.nodeVersion,
      diskFull: () =>
        tooFull(
          stack,
          existsSync(layout.app) ? layout.app : stack.home,
          databasePaths(configFor(fresh(), "prod", "localhost"))
        ),
      source: {
        ...source,
        fetchMain: async (signal) => {
          makeApp(layout)
          return await source.fetchMain(signal)
        },
      },
      ask: askGitHub,
      stepsDone: () =>
        readStepsDone(
          readText(
            join(
              stackDirOf(stack.platform, stack.env, stack.home),
              "setup.json"
            )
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
          databasePaths(configFor(fresh(), "prod", "localhost"))["gate"] ?? "",
          id
        ),
      writeHistory,
      createJournal: createJournal(layout),
      startRunner: run,
      checkout,
      log,
    }),
    recover: () => run(false),
    isCurrent: () => state().current === versionOf(stack.repoRoot),
    clean: async () => {
      const { history, journal, leftover } = state()
      return journal === undefined && !leftover
        ? await cleanVersions(layout, uid, history, now(), () => source.prune())
        : false
    },
  }
}

/** `stack update [--older]` and `stack trial [--check]`, with the stack's effects as they are. */
export async function updateMain(
  argv: readonly string[],
  stack: Deps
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
    const parent = process.ppid
    if (command === "trial")
      return await trial(
        {
          ...settled,
          journal: () => state().journal,
          orphaned: () => process.ppid !== parent,
        },
        args[0] === "--check"
      )
    const source = realSource(layout, stack.env)
    return await terminalUpdate(args, {
      repoRoot: stack.repoRoot,
      exec: stack.exec,
      now: stack.clock.now,
      sleep: stack.clock.sleep,
      state,
      running: async () =>
        runningVersion(layout, uid, runDirOf(stack)) ??
        (await commitAtStart(stack, join(runDirOf(stack), "gate.pid"))),
      source: {
        ...source,
        fetchFromCheckout: async (path, commits) => {
          makeApp(layout)
          return await source.fetchFromCheckout(path, commits)
        },
      },
      createJournal: createJournal(layout),
      startRunner: (fresh) => start(stack, layout, fresh),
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
    sayFailure(stack, error)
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
      ["--disable-warning=ExperimentalWarning", installedBin(layout), ...argv],
      { stdio: "inherit" }
    )
    child.once("exit", (code) => resolve(code ?? 1))
    child.once("error", () => resolve(127))
  })
