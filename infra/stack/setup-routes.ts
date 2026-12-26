// The supervisor's part of the guided setup and the doctor (ADR 0025). The gate relays these for a
// signed-in owner and checks them first; they are checked again here, because this is where they act:
//   GET  /setup           what this Mac knows by itself, what the person did, what eido repaired
//   POST /setup/records   the person did a step, or left it for later
//   POST /setup/settings  settings a setup step declares; what reads them is started again
//   POST /setup/repairs   one repair eido can make by itself
// Every answer is a StackSetup. The last two answer 202 first and do the work after the reply, since
// it can restart the gate that carries it.
import {
  FEATURES,
  newlyProved,
  settingFields,
  validateSetupRecordRequest,
  validateSetupRepairRequest,
  validateSetupSettingsRequest,
  type Fact,
  type SetupFeature,
  type SetupInstall,
  type StackSetup,
} from "@eido/schemas"

import {
  configFor,
  hostNow,
  hostProbe,
  isRunning,
  isStopped,
  lookWithSettings,
  owesStart,
  oweStart,
  repairsOf,
  restartParts,
  settleStart,
  setupFileDeps,
  type Deps as StackDeps,
} from "./cli.ts"
import {
  planeOf,
  runFilePath,
  type Mode,
  type ProcessName,
  type ProcessSpec,
  type RunFile,
} from "./config.ts"
import { hostFacts } from "./facts/index.ts"
import { repair, repairRefusal } from "./repairs.ts"
import { formatTried, putBackTried, triedBetween } from "./setting-trying.ts"
import { addRecords, readSetupFile } from "./setup-file.ts"
import {
  apiSettingProblem,
  applyStackSettings,
  isSettingKey,
  readStackSettings,
  stackSettingsPath,
  writeStackSettings,
  type StackSettings,
} from "./settings.ts"
import { messageOf, parseBody, refuse, type Reply } from "./supervisor-reply.ts"

export type SetupRoutesDeps = {
  /** The stack CLI's effects, with the environment as the supervisor was started with. */
  stack: StackDeps
  /** Replaces the file atomically at mode 0600. */
  writeSettings: (path: string, text: string) => void
  /** Nothing else stops or starts a part of eido now; waits a moment for one that is nearly done. */
  free: () => Promise<boolean>
  /**
   * Takes the one place for stopping and starting parts, and runs `work` once released; undefined
   * when it is taken.
   */
  occupy: (work: () => Promise<void>) => (() => void) | undefined
  log: (line: string) => void
}

/** How long one look at the Mac serves the app, which asks again while a step is under way. */
const LOOK_MS = 5_000
/** Between the reply and the work, so the gate has passed the reply on before it is stopped. */
const REPLY_MS = 500
const BUSY = refuse(409, "busy", "a part of eido is starting or stopping")

const features: readonly SetupFeature[] = FEATURES
const DECLARED = settingFields(features)

/** Why the setup may not write `key`: only what a step or a fix declares, and a fixed value as it is. */
function undeclared(key: string, value: string): string | undefined {
  const fields = DECLARED.filter((field) => field.key === key)
  if (fields.length === 0) return `${key} is not a setting the setup changes`
  return fields.some(
    (field) => field.value === undefined || field.value === value
  )
    ? undefined
    : `${key} does not take that value here`
}

const reads = ({ args, env, port }: ProcessSpec): string =>
  JSON.stringify([args, env, port])

export function createSetupRoutes(deps: SetupRoutesDeps) {
  const settingsPath = () =>
    stackSettingsPath(deps.stack.env, deps.stack.home, deps.stack.platform)
  const settingsNow = (): StackSettings =>
    readStackSettings(deps.stack.files, settingsPath(), deps.stack.platform)
  const withSettings = (settings: StackSettings): StackDeps => ({
    ...deps.stack,
    env: applyStackSettings(deps.stack.env, settings),
    out: deps.log,
    err: deps.log,
  })

  /** The stack with its settings, and why they could not be read when they could not. */
  function stackNow(): { stack: StackDeps; unreadable?: Error } {
    const { deps: stack, unreadable } = lookWithSettings({
      ...deps.stack,
      out: deps.log,
      err: deps.log,
    })
    return { stack, ...(unreadable === undefined ? {} : { unreadable }) }
  }

  let looked: { at: number; facts: Promise<Fact[]> } | undefined

  function facts(): Promise<Fact[]> {
    const now = deps.stack.clock.now()
    if (looked !== undefined && now - looked.at < LOOK_MS) return looked.facts
    const { stack, unreadable } = stackNow()
    const asked = hostFacts(
      hostProbe(stack),
      { serve: true, kind: "look" },
      unreadable
    ).then(({ found, unchecked }) => {
      for (const why of unchecked) deps.log(`setup | not checked: ${why}`)
      return found.map(({ fact }) => fact)
    })
    looked = { at: now, facts: asked }
    return asked
  }

  const install = (stack: StackDeps): SetupInstall => ({
    platform: stack.platform,
    plane: planeOf(stack.env),
  })

  /**
   * Writes down the steps the Mac's own facts prove, so an older install starts with what it already
   * has. The gate sends the ones it and core prove (POST /setup/records).
   */
  function remember(stack: StackDeps, known: readonly Fact[]) {
    const file = setupFileDeps(stack)
    return addRecords(
      file,
      newlyProved(
        FEATURES,
        known,
        readSetupFile(file).records,
        install(stack),
        new Date(stack.clock.now()).toISOString()
      )
    )
  }

  async function answer(status: 200 | 202): Promise<Reply> {
    const known = await facts()
    const { stack } = stackNow()
    const { records, repaired } = remember(stack, known)
    return {
      status,
      body: {
        install: install(stack),
        facts: known,
        records,
        repaired,
      } satisfies StackSetup,
    }
  }

  async function record(body: string): Promise<Reply> {
    const parsed = parseBody(body, validateSetupRecordRequest)
    if (!parsed.ok) return parsed.reply
    const { step, version, state } = parsed.value
    const declared = features
      .flatMap(({ id, steps }) =>
        steps.map((one) => ({ key: `${id}/${one.id}`, version: one.version }))
      )
      .find(({ key }) => key === step)
    if (declared === undefined)
      return refuse(400, "invalid_body", `there is no setup step ${step}`)
    // Someone who looked at another version of the step has not seen what this one asks.
    if (declared.version !== version)
      return refuse(
        409,
        "stale_settings",
        `${step} is at version ${declared.version}; look at it again`
      )
    const { stack } = stackNow()
    addRecords(setupFileDeps(stack), [
      {
        step,
        version,
        state,
        at: new Date(stack.clock.now()).toISOString(),
      },
    ])
    return await answer(200)
  }

  /** The processes that run now and would start differently with `next`, in start order. */
  async function readersOf(
    before: StackDeps,
    next: StackDeps
  ): Promise<ProcessName[]> {
    const mode: Mode = "prod"
    const old = configFor(before, mode, "localhost")
    const changed = configFor(next, mode, "localhost").processes.filter(
      (spec) =>
        old.processes.some(
          (was) => was.name === spec.name && reads(was) !== reads(spec)
        )
    )
    // Core holds its line to the gate, so it is started again behind a new one.
    const names = new Set(changed.map(({ name }) => name))
    if (names.has("gate")) names.add("core")
    const running: ProcessName[] = []
    for (const { name } of old.processes)
      if (names.has(name) && (await isRunning(before, old, name)))
        running.push(name)
    return running
  }

  const runFile = (stack: StackDeps, name: RunFile): string =>
    runFilePath(configFor(stack, "prod", "localhost"), name)

  async function changeSettings(body: string): Promise<Reply> {
    const parsed = parseBody(body, validateSetupSettingsRequest)
    if (!parsed.ok) return parsed.reply
    if (deps.stack.updating() || !(await deps.free())) return BUSY
    const { unreadable } = stackNow()
    if (unreadable !== undefined)
      return refuse(409, "unavailable", messageOf(unreadable))
    const path = settingsPath()
    const text = deps.stack.files.read(path)
    const before = settingsNow()
    const next: StackSettings = { ...before }
    for (const { key, value } of parsed.value.set) {
      const problem = undeclared(key, value) ?? apiSettingProblem(key, value)
      if (problem !== undefined || !isSettingKey(key))
        return refuse(400, "invalid_body", problem ?? `unknown setting ${key}`)
      if (value === "") delete next[key]
      else next[key] = value
    }
    const [old, changed] = [withSettings(before), withSettings(next)]
    let names: ProcessName[]
    try {
      names = await readersOf(old, changed)
    } catch (error) {
      // Each value is fine by itself, and together they make no config the stack can start.
      return refuse(400, "invalid_body", messageOf(error))
    }
    if (names.length > 0)
      try {
        // Asked before anything is written: a gate started without its address refuses the phone.
        await hostNow(changed)
      } catch (error) {
        return refuse(409, "unavailable", messageOf(error))
      }

    // Somebody else's change came in meanwhile, and writing `next` would undo it.
    if (deps.stack.files.read(path) !== text) return BUSY
    const files = { ...deps.stack.files, replace: deps.writeSettings }
    const write = () => {
      writeStackSettings(files, path, next, deps.stack.platform)
      looked = undefined
      deps.log(
        `setup | changed ${parsed.value.set.map(({ key }) => key).join(", ")}; starting again: ${names.join(", ") || "nothing"}`
      )
    }
    if (names.length === 0) {
      write()
      forget(old, "setting-put-back")
      return await answer(202)
    }
    const tried = triedBetween(
      before,
      next,
      parsed.value.set.map(({ key }) => key)
    )
    const tryIt = () => {
      files.replace(runFile(old, "setting-trying"), formatTried(tried))
      write()
    }
    /** Whether the try is over; not when an update took over before the parts proved the setting. */
    const tryChange = async (): Promise<boolean> => {
      // `stack:stop` ran since the reply: the settings are read at the next start.
      if (isStopped(old)) return true
      // Owed from here on, so a stop, which settles it, is seen at each step.
      oweStart(old)
      const failure = await started(changed, names)
      if (!owesStart(old)) return true
      if (failure === undefined) {
        settleStart(old)
        // The update starts eido next, and that start takes the setting back.
        if (deps.stack.updateTurn() === "wait") return false
        forget(old, "setting-put-back")
        return true
      }
      deps.log(`setup | ${failure}; putting the old settings back`)
      let back = old
      let damaged: Error | undefined
      try {
        // Beside whatever else was changed since.
        putBackTried(files, path, deps.stack.platform, tried)
        back = withSettings(settingsNow())
      } catch (error) {
        damaged = new Error(messageOf(error))
      }
      files.write(runFile(old, "setting-put-back"), `${failure}\n`)
      if ((await started(back, names)) === undefined) settleStart(old)
      // What ran before starts as it was. The next start takes the setting back.
      if (damaged !== undefined) throw damaged
      return true
    }
    return await afterReply(tryIt, async () => {
      if (await tryChange()) forget(old, "setting-trying")
    })
  }

  /** Runs `first` and answers 202, then does the work, and looks at the Mac anew after it. */
  async function afterReply(
    first: () => void,
    work: () => Promise<void>
  ): Promise<Reply> {
    let begun = false
    const release = deps.occupy(async () => {
      if (!begun) return
      await deps.stack.clock.sleep(REPLY_MS)
      try {
        await work()
      } catch (error) {
        deps.log(`setup | ${messageOf(error)}`)
      }
      looked = undefined
    })
    if (release === undefined) return BUSY
    try {
      first()
      begun = true
      return await answer(202)
    } finally {
      release()
    }
  }

  const forget = (stack: StackDeps, name: RunFile): void => {
    const path = runFile(stack, name)
    if (stack.files.exists(path)) stack.files.remove(path)
  }

  /** Why `names` did not come up again, or undefined; a throw is a reason like any other. */
  async function started(
    stack: StackDeps,
    names: readonly ProcessName[]
  ): Promise<string | undefined> {
    try {
      return await restartParts(stack, names)
    } catch (error) {
      return messageOf(error)
    }
  }

  async function runRepair(body: string): Promise<Reply> {
    const parsed = parseBody(body, validateSetupRepairRequest)
    if (!parsed.ok) return parsed.reply
    const { repair: name } = parsed.value
    const { stack, unreadable } = stackNow()
    const repairs = repairsOf(stack, unreadable)
    const refusal = repairRefusal(repairs, name)
    if (refusal !== undefined) return refuse(409, refusal.code, refusal.message)
    if (repairs.updating() || !(await deps.free())) return BUSY
    return await afterReply(
      () => undefined,
      async () => {
        try {
          const changed = await repair(repairs, name)
          deps.log(`setup | ${name}: ${changed ? "done" : "nothing to do"}`)
        } catch (error) {
          deps.log(`setup | ${name} failed: ${messageOf(error)}`)
        }
      }
    )
  }

  return {
    /** The reply, or undefined for a route that is not the setup's. */
    route: async (
      method: string,
      path: string,
      body: string
    ): Promise<Reply | undefined> => {
      switch (`${method} ${path}`) {
        case "GET /setup":
          return await answer(200)
        case "POST /setup/records":
          return await record(body)
        case "POST /setup/settings":
          return await changeSettings(body)
        case "POST /setup/repairs":
          return await runRepair(body)
        default:
          return undefined
      }
    },
  }
}
