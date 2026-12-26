// `pnpm --filter @eido/infra llama <command>`
//   verify                 check llama-server's build and the active profile's model size and
//                          SHA-256 against infra/model.lock; exit 1 on any mismatch
//   verify-archive PATH    check a downloaded llama.cpp release asset against the lock
//   fetch [--model ID] [--build-only]
//                          download the pinned build and a profile's model (default: the active
//                          one) from the lock's URLs, verify them, and install them; with
//                          --build-only, the build alone (the model comes from the AI model card)
//   list                   each profile: on disk or not, verified or not, added, default, active,
//                          small
//   add REPO FILE [--revision SHA] [--id ID] [--marker TEXT] [--kwargs JSON]
//                          add a Hugging Face GGUF as a profile in the user's own profiles file,
//                          with the size and sha256 the Hub reports at that revision
//   use ID                 make ID the active profile (EIDO_LLAMA_MODEL in the stack settings
//                          file), then restart the LaunchAgent when it is installed
//   use ID --small         make ID the second, smaller model (EIDO_LLAMA_SMALL_MODEL), served
//                          beside the active one on a port of its own; on macOS, install or restart
//                          its LaunchAgent. Refused when the two do not fit in memory together.
//   use --small --off      stop the small model, remove its LaunchAgent and clear the setting
//   launch | start [--small]
//                          verify, then run llama-server on 127.0.0.1 with --jinja, wait for
//                          /health and check /props; stays in the foreground (launchd runs launch).
//                          Refuses a profile that has not passed check-template. Writes the
//                          active profile to the stack settings file when none was chosen, and
//                          stops a small model that cannot run beside it. With --small, the same
//                          server for the small model, on its own port.
//   check-template [--model ID]
//                          the chat template is the model's, the rendered prompt for a fixed
//                          conversation matches the reference fixture (when there is one), and a
//                          JSON-schema request returns valid JSON. Without --model it checks the
//                          running server; with it, it starts llama-server for that profile, checks
//                          and stops it. A pass is recorded, which verifies the profile here.
//   plan                   print the LaunchAgent plist and the launchctl command; changes nothing
//   install                on macOS, write and bootstrap com.eido.llama-server; on Windows and
//                          Linux, fetch the pinned build and model (--model ID)
//   uninstall              boot out and remove com.eido.llama-server
//   status                 launchd's view of the job, who listens on the port, and /health; the
//                          same for the small model when one is set
// plan, uninstall and status are macOS only (launchd and lsof); the rest also run on Windows and
// Linux. Effects and the platform are passed in, so tests never run a real model, binary,
// launchctl or network, and cover every platform on any host.
import { join, posix, win32 } from "node:path"

import { loopbackOnlyFinding, parseListeners } from "../host/checks.ts"
import {
  buildConfig,
  envValue,
  launchEnv,
  lockPathFrom,
  smallLaunchEnv,
  type Env,
  type LlamaConfig,
  type Platform,
} from "./config.ts"
import {
  planeOf,
  platformOf,
  smallLlamaPortOf,
  smallPortProblem,
} from "../stack/config.ts"
import {
  applyStackSettings,
  getStackSetting,
  readStackSettings,
  stackSettingsPath,
  writeStackSetting,
  type SettingKey,
  type SettingsFiles,
} from "../stack/settings.ts"
import { fetchBuild, fetchModel, type FetchDeps } from "./fetch.ts"
import { hubFile, profileSection } from "./hf.ts"
import {
  bootoutArgs,
  bootstrapArgs,
  buildPlist,
  kickstartArgs,
  LABEL,
  layout,
  parsePrint,
  printArgs,
  SMALL_LABEL,
  target,
  type Label,
} from "./launchd.ts"
import {
  modelPathOf,
  parseLock,
  parseUserProfiles,
  selectBuild,
  selectProfile,
  type ModelLock,
  type ModelProfile,
  unchosenProfile,
  withUserProfiles,
} from "./lock.ts"
import { pairProblem } from "./memory.ts"
import {
  baseUrl,
  checkHiddenTokens,
  checkJsonSchema,
  DEFAULT_HIDDEN_TOKENS,
  checkProps,
  checkRenderedPrompt,
  serverArgs,
  waitHealthy,
  type Fetch,
} from "./server.ts"
import { hasPass, withPass } from "./verified.ts"
import {
  verifyBuild,
  verifyModel,
  type FileProbe,
  type RunResult,
} from "./verify.ts"

export type ServerProcess = {
  /** Resolves with the exit code (1 when killed by a signal). */
  exited: Promise<number>
  kill: (signal: "SIGTERM") => void
}

export type Deps = {
  readText: (path: string) => string
  probe: FileProbe
  run: (command: string, args: readonly string[]) => Promise<RunResult>
  spawn: (command: string, args: readonly string[]) => ServerProcess
  fetch: Fetch
  download: FetchDeps["download"]
  sleep: (ms: number) => Promise<void>
  /** Calls the handler on SIGTERM or SIGINT. */
  onStopSignal: (handler: () => void) => void
  fs: FetchDeps["fs"] & {
    writeFile: (path: string, text: string) => void
  }
  /** The stack settings store (`stack.env`), shared with `pnpm stack:setup`. */
  settings: SettingsFiles
  env: Env
  home: string
  platform: Platform
  /** The user id launchd's gui domain is named by; undefined where there is none (Windows). */
  uid: number | undefined
  /** This machine's memory in bytes. */
  totalMemory: number
  /** Absolute paths of node and of `infra/llama/bin.ts`, for the LaunchAgent. */
  node: string
  launcher: string
  /** `infra/model.lock` in this checkout. */
  defaultLockPath: string
  /** Where the reference prompts live: `<fixtureDir>/<model file name>.prompt.txt`. */
  fixtureDir: string
  out: (line: string) => void
  err: (line: string) => void
}

/** How long launch waits for /health after starting llama-server (cold load from disk). */
export const READY_TIMEOUT_MS = 180_000

const USAGE =
  "usage: llama verify|verify-archive PATH|fetch [--model ID] [--build-only]|list|add REPO FILE [--revision SHA] [--id ID] [--marker TEXT] [--kwargs JSON]|use ID [--small]|use --small --off|launch [--small]|start [--small]|check-template [--model ID]|plan|install|uninstall|status"

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`

export type Base = { lock: ModelLock; config: LlamaConfig }

type Loaded = Base & { profile: ModelProfile; modelPath: string }

/** model.lock, plus the user's own profiles when that file exists. */
export function loadBase(deps: Deps): Base {
  const lockPath = lockPathFrom(deps.env, deps.defaultLockPath)
  const lock = parseLock(deps.readText(lockPath))
  const config = buildConfig(
    deps.env,
    deps.home,
    deps.defaultLockPath,
    lock,
    deps.platform
  )
  if (!deps.fs.exists(config.profilesPath)) return { lock, config }
  const user = parseUserProfiles(
    deps.readText(config.profilesPath),
    config.profilesPath
  )
  return { lock: withUserProfiles(lock, user, config.profilesPath), config }
}

/** Verified in model.lock, or passed check-template on this machine with this file and build. */
function isVerified(deps: Deps, { lock, config }: Base, profile: ModelProfile) {
  if (profile.verified) return true
  return (
    deps.fs.exists(config.verifiedPath) &&
    hasPass(deps.readText(config.verifiedPath), profile, lock.llamaCppBuild)
  )
}

const unverified = (base: Base, profile: ModelProfile): string =>
  `FAIL: profile ${profile.id} has not passed llama check-template with llama.cpp ${base.lock.llamaCppBuild} on this machine; run llama check-template --model ${profile.id}`

/** The tracking issue for running llama-server as a service outside macOS. */
const SERVICE_ISSUE = "#629"

/** launchd's user id on macOS; undefined (after saying why) on any other platform. */
function launchdUid(deps: Deps, command: string): number | undefined {
  if (deps.platform.os === "darwin" && deps.uid !== undefined) return deps.uid
  deps.err(
    `FAIL: llama ${command} needs launchd and is not supported on this platform yet (${SERVICE_ISSUE})`
  )
  return undefined
}

/** The key in `stack.env` holding the active profile id. An exported variable wins over it. */
const MODEL_KEY = "EIDO_LLAMA_MODEL"

/** The small model's keys: its profile id, unset or empty when there is none, and its port. */
const SMALL_MODEL_KEY = "EIDO_LLAMA_SMALL_MODEL"
const SMALL_PORT_KEY = "EIDO_LLAMA_SMALL_PORT"

const settingsPathOf = (deps: Deps): string =>
  stackSettingsPath(deps.env, deps.home, platformOf(deps.platform.os))

/** A setting from the settings file; undefined when unset or empty. */
function savedSetting(deps: Deps, key: SettingKey): string | undefined {
  const fromFile = getStackSetting(
    deps.settings,
    settingsPathOf(deps),
    key,
    platformOf(deps.platform.os)
  )
  return fromFile === "" ? undefined : fromFile
}

/** A setting from the environment, else the settings file; undefined when unset or empty. */
const settingOf = (deps: Deps, key: SettingKey): string | undefined =>
  envValue(deps.env, key) ?? savedSetting(deps, key)

const smallId = (deps: Deps): string | undefined =>
  settingOf(deps, SMALL_MODEL_KEY)

/** The profile id this machine runs with nothing chosen and `small` as its small model. */
const unchosenId = (
  deps: Deps,
  { lock, config }: Base,
  small: string | undefined
): string =>
  unchosenProfile(
    lock,
    (profile) =>
      deps.fs.exists(modelPathOf(profile, config.modelDir, config.join)),
    small
  )

/** The active profile id: EIDO_LLAMA_MODEL, else the one that runs with nothing chosen. */
const activeId = (deps: Deps, base: Base): string =>
  settingOf(deps, MODEL_KEY) ?? unchosenId(deps, base, smallId(deps))

/** The same for launchd's server, which never sees a variable exported in this shell. */
const savedActiveId = (deps: Deps, base: Base): string =>
  savedSetting(deps, MODEL_KEY) ??
  unchosenId(deps, base, savedSetting(deps, SMALL_MODEL_KEY))

/**
 * Writes down the model this machine runs, when none was chosen and that model's file is here.
 * From then on it is read, and a file that is lost, moved or downloaded does not change it.
 * Returns the id it wrote.
 */
function recordActive(deps: Deps, base: Base): string | undefined {
  if (savedSetting(deps, MODEL_KEY) !== undefined) return undefined
  const profile = selectProfile(base.lock, savedActiveId(deps, base))
  if (!deps.fs.exists(withProfile(base, profile).modelPath)) return undefined
  writeModelSetting(deps, MODEL_KEY, profile.id)
  return profile.id
}

/** The environment as the stack reads it: what this shell exports, then the settings file. */
const stackEnv = (deps: Deps) =>
  applyStackSettings(
    deps.env,
    readStackSettings(
      deps.settings,
      settingsPathOf(deps),
      platformOf(deps.platform.os)
    )
  )

/** Says why the small model's port cannot be used, and returns whether that is so. */
function refuseSmallPort(deps: Deps, base: Base): boolean {
  const { port } = smallBase(deps, base).config
  // The main server's own port can come from its LaunchAgent alone.
  const problem =
    port === base.config.port
      ? `${SMALL_PORT_KEY} is the main model's port, ${port}`
      : smallPortProblem(stackEnv(deps))
  if (problem === undefined) return false
  deps.err(`FAIL: the small model needs a port of its own: ${problem}`)
  return true
}

/** The configuration the small model runs with: the main one's, on the small port. */
const smallBase = (deps: Deps, base: Base): Base => ({
  ...base,
  config: {
    ...base.config,
    port: smallLlamaPortOf({
      [SMALL_PORT_KEY]: settingOf(deps, SMALL_PORT_KEY),
    }),
  },
})

function withProfile(base: Base, profile: ModelProfile): Loaded {
  return {
    ...base,
    profile,
    modelPath: modelPathOf(profile, base.config.modelDir, base.config.join),
  }
}

/** Build first (fast), then the model hash. Logs both digests on a mismatch. */
async function verify(
  deps: Deps,
  { lock, config, profile, modelPath }: Loaded
): Promise<boolean> {
  deps.out(
    `pin: profile ${profile.id}, ${profile.model} ${profile.quantization} (${modelPath}), llama.cpp ${lock.llamaCppBuild}`
  )
  const build = await verifyBuild(config.binary, lock, deps.run)
  if (!build.ok) {
    deps.err(`FAIL: ${build.message}`)
    return false
  }
  deps.out(
    `ok: ${config.binary} is ${lock.llamaCppBuild} (${lock.llamaCppCommit})`
  )
  const model = await verifyModel(modelPath, profile, deps.probe)
  if (!model.ok) {
    deps.err(`FAIL: ${model.message}`)
    return false
  }
  deps.out(
    `ok: ${modelPath} sha256 ${model.sha256} (hashed in ${seconds(model.hashMs)})`
  )
  return true
}

/** The last part of a path on the configured platform, so a Windows path splits on a backslash. */
const fileName = (config: LlamaConfig, path: string): string =>
  (config.windows ? win32 : posix).basename(path)

async function verifyArchive(
  deps: Deps,
  { lock, config }: Base,
  path: string | undefined
): Promise<number> {
  if (path === undefined) {
    deps.err(USAGE)
    return 2
  }
  const asset = selectBuild(lock, config.platform)
  if (fileName(config, path) !== asset.asset) {
    deps.err(`FAIL: ${path} is not ${asset.asset}`)
    return 1
  }
  if ((await deps.probe.size(path)) === undefined) {
    deps.err(`FAIL: no file at ${path}`)
    return 1
  }
  const actual = await deps.probe.sha256(path)
  if (actual !== asset.sha256) {
    deps.err(
      `FAIL: ${path}: sha256 mismatch: expected ${asset.sha256}, actual ${actual}`
    )
    return 1
  }
  deps.out(`ok: ${path} sha256 ${actual}`)
  return 0
}

type Serving = { child: ServerProcess; ms: number; stopping: () => boolean }

/**
 * Verifies, starts llama-server for the profile and waits for /health. Returns the exit code
 * instead when it does not get there: 1 on a failure, 0 when a stop signal came first. `room` runs
 * between the two, so nothing is stopped for a model that cannot start.
 */
async function serve(
  deps: Deps,
  loaded: Loaded,
  room: () => Promise<boolean> = () => Promise.resolve(true)
): Promise<Serving | number> {
  if (!(await verify(deps, loaded)) || !(await room())) {
    deps.err("llama-server was not started")
    return 1
  }
  const { config, profile } = loaded
  const args = serverArgs(loaded.modelPath, config.port, profile)
  deps.out(`$ ${config.binary} ${args.join(" ")}`)
  const child = deps.spawn(config.binary, args)
  let stopping = false
  deps.onStopSignal(() => {
    stopping = true
    child.kill("SIGTERM")
  })
  const ready = await waitHealthy(config.port, READY_TIMEOUT_MS, {
    fetch: deps.fetch,
    sleep: deps.sleep,
    now: deps.probe.now,
    exited: child.exited,
  })
  if (stopping) {
    await child.exited
    return 0
  }
  if (!ready.ok) {
    deps.err(`FAIL: ${ready.message}`)
    child.kill("SIGTERM")
    await child.exited
    return 1
  }
  return { child, ms: ready.ms, stopping: () => stopping }
}

const markerText = (profile: ModelProfile): string =>
  profile.chatTemplateMarker === undefined
    ? "chat template loaded"
    : `chat template has ${profile.chatTemplateMarker}`

async function launch(
  deps: Deps,
  loaded: Loaded,
  room?: () => Promise<boolean>
): Promise<number> {
  const { config, profile } = loaded
  if (!isVerified(deps, loaded, profile)) {
    deps.err(unverified(loaded, profile))
    deps.err("llama-server was not started")
    return 1
  }
  const started = await serve(deps, loaded, room)
  if (typeof started === "number") return started
  const { child, ms, stopping } = started
  const props = await checkProps(
    config.port,
    profile.chatTemplateMarker,
    deps.fetch
  )
  if (!props.ok) {
    deps.err(`FAIL: ${props.message}`)
    child.kill("SIGTERM")
    await child.exited
    return 1
  }
  deps.out(
    `ok: llama-server ready on ${baseUrl(config.port)} in ${seconds(ms)}; profile ${profile.id}, ${markerText(profile)}`
  )
  const code = await child.exited
  if (stopping()) return 0
  deps.err(`llama-server exited with code ${code}`)
  return code === 0 ? 1 : code
}

/** Says why the two cannot run at once, and returns whether that is so. */
function refusePair(
  deps: Deps,
  main: ModelProfile,
  small: ModelProfile
): boolean {
  const problem = pairProblem(main, small, deps.totalMemory)
  if (problem === undefined) return false
  deps.err(`FAIL: ${problem}`)
  return true
}

/**
 * `launch` for the small slot. The settings file can also be edited by hand or on a settings card,
 * so the pair is checked again here, before anything is loaded.
 */
async function launchSmall(deps: Deps, base: Base): Promise<number> {
  const id = smallId(deps)
  if (id === undefined) {
    deps.err(
      `FAIL: no small model is set (${SMALL_MODEL_KEY}); run llama use ID --small, or llama use --small --off to remove its LaunchAgent`
    )
    return 1
  }
  const small = selectProfile(base.lock, id)
  if (
    refusePair(deps, selectProfile(base.lock, activeId(deps, base)), small) ||
    refuseSmallPort(deps, base)
  ) {
    deps.err("llama-server was not started")
    return 1
  }
  return launch(deps, withProfile(smallBase(deps, base), small))
}

/** How long a server may take to answer whether it is there. */
const ANSWER_TIMEOUT_MS = 1_500

/** Whether a server is on the port. One that takes the request and is too busy to answer is. */
async function answers(deps: Deps, port: number): Promise<boolean> {
  try {
    await deps.fetch(`${baseUrl(port)}/health`, {
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    })
    return true
  } catch (error) {
    return error instanceof Error && error.name === "TimeoutError"
  }
}

/** Why the small model cannot run beside `main`, or undefined when it can or there is none. */
function besideSmall(
  deps: Deps,
  base: Base,
  main: ModelProfile
): string | undefined {
  // A small id the lock does not know cannot run, so it takes no memory.
  const small = base.lock.profiles.find((p) => p.id === smallId(deps))
  return small && pairProblem(main, small, deps.totalMemory)
}

/**
 * Stops a small model that cannot run beside `main`, and returns whether `main` can start. The main
 * model comes first: with none, eido answers nothing, and without the small one it only answers
 * slower. The LaunchAgent goes with its plist, since launchd would start it again at every login
 * only for it to refuse. The setting stays, so status and the doctor can say what to do.
 */
async function makeRoom(
  deps: Deps,
  base: Base,
  main: ModelProfile
): Promise<boolean> {
  const problem = besideSmall(deps, base, main)
  if (problem === undefined) return true
  const uid = deps.platform.os === "darwin" ? deps.uid : undefined
  if (
    uid !== undefined &&
    (deps.fs.exists(layout(deps.home, SMALL_LABEL).plistPath) ||
      (await isLoaded(deps, uid, SMALL_LABEL)))
  ) {
    deps.out(`note: ${problem}`)
    deps.out("note: the main model comes first, so the small one is stopped")
    if ((await uninstall(deps, uid, SMALL_LABEL)) === 0)
      await waitUnloaded(deps, uid, SMALL_LABEL)
  }
  const { port } = smallBase(deps, base).config
  if (!(await answers(deps, port))) return true
  deps.err(`FAIL: ${problem}`)
  deps.err(
    `FAIL: a server still answers on ${baseUrl(port)}, the small model's port; stop llama launch --small where it runs`
  )
  return false
}

async function templateChecks(
  deps: Deps,
  { lock, config, profile, modelPath }: Loaded
): Promise<number> {
  const file = fileName(config, modelPath)
  const referencePath = join(deps.fixtureDir, `${file}.prompt.txt`)
  const reference = deps.fs.exists(referencePath)
    ? deps.readText(referencePath)
    : undefined
  if (reference === undefined)
    deps.out(
      `note: no reference prompt at ${referencePath}; the rendered prompt is not compared`
    )
  const checks = [
    [
      "chat template",
      await checkProps(config.port, profile.chatTemplateMarker, deps.fetch),
    ],
    ...(reference === undefined
      ? []
      : ([
          [
            "rendered prompt",
            await checkRenderedPrompt(config.port, reference, deps.fetch),
          ],
        ] as const)),
    ["JSON-schema request", await checkJsonSchema(config.port, deps.fetch)],
    [
      "no hidden tokens",
      await checkHiddenTokens(
        config.port,
        profile.hiddenTokens ?? DEFAULT_HIDDEN_TOKENS,
        deps.fetch
      ),
    ],
  ] as const
  let code = 0
  for (const [name, check] of checks) {
    if (check.ok) deps.out(`ok: ${name}`)
    else {
      deps.err(`FAIL: ${name}: ${check.message}`)
      code = 1
    }
  }
  if (code !== 0) return code
  deps.out(`ok: template check passed on ${lock.llamaCppBuild} with ${file}`)
  const record = deps.fs.exists(config.verifiedPath)
    ? deps.readText(config.verifiedPath)
    : ""
  deps.fs.mkdir(config.stackDir)
  deps.fs.writeFile(
    config.verifiedPath,
    withPass(record, profile, lock.llamaCppBuild)
  )
  deps.out(`ok: recorded the pass for ${profile.id} in ${config.verifiedPath}`)
  return 0
}

async function checkTemplate(
  deps: Deps,
  base: Base,
  args: readonly string[]
): Promise<number> {
  const model = option(args, "--model")
  if (!model.ok) {
    deps.err(USAGE)
    return 2
  }
  if (model.value === undefined) {
    const loaded = withProfile(
      base,
      selectProfile(base.lock, activeId(deps, base))
    )
    if (!isVerified(deps, base, loaded.profile)) {
      deps.err(
        `FAIL: profile ${loaded.profile.id} is not verified, so launch does not run it; run llama check-template --model ${loaded.profile.id}`
      )
      return 1
    }
    return templateChecks(deps, loaded)
  }
  const loaded = withProfile(base, selectProfile(base.lock, model.value))
  const { port } = base.config
  const problem = besideSmall(deps, base, loaded.profile)
  // A small server that is not running takes no memory.
  if (
    problem !== undefined &&
    (await answers(deps, smallBase(deps, base).config.port))
  ) {
    deps.err(`FAIL: ${problem}`)
    return 1
  }
  if (await answers(deps, port)) {
    deps.err(
      `FAIL: a server already answers on ${baseUrl(port)}; stop it so check-template can start ${loaded.profile.id} there`
    )
    return 1
  }
  const started = await serve(deps, loaded)
  if (typeof started === "number") return 1
  try {
    return await templateChecks(deps, loaded)
  } finally {
    started.child.kill("SIGTERM")
    await started.child.exited
  }
}

function plist(deps: Deps, config: LlamaConfig): string {
  return buildPlist({
    home: deps.home,
    node: deps.node,
    launcher: deps.launcher,
    env: launchEnv(config),
  })
}

const isLoaded = async (
  deps: Deps,
  uid: number,
  label: Label
): Promise<boolean> =>
  (await deps.run("launchctl", printArgs(uid, label))).code === 0

/** How long to wait for launchd to finish tearing down the old job, whose server frees its memory. */
const UNLOAD_POLLS = 100
const UNLOAD_POLL_MS = 250

/** bootout returns before launchd has finished, and bootstrap refuses a label still loaded. */
async function waitUnloaded(
  deps: Deps,
  uid: number,
  label: Label
): Promise<void> {
  for (
    let polls = 0;
    polls < UNLOAD_POLLS && (await isLoaded(deps, uid, label));
    polls++
  )
    await deps.sleep(UNLOAD_POLL_MS)
}

async function install(
  deps: Deps,
  uid: number,
  loaded: Loaded
): Promise<number> {
  const { config, modelPath, profile } = loaded
  // launchd would restart a launcher that refuses the profile, over and over.
  if (!isVerified(deps, loaded, profile)) {
    deps.err(unverified(loaded, profile))
    return 1
  }
  for (const [what, path] of [
    ["llama-server", config.binary],
    ["model file", modelPath],
  ] as const) {
    if (!deps.fs.exists(path)) {
      deps.err(`FAIL: no ${what} at ${path}; see infra/llama-server.md`)
      return 1
    }
  }
  const paths = layout(deps.home)
  // bootstrap refuses a label that is already loaded, so a re-install boots the old job out first.
  if (await isLoaded(deps, uid, LABEL))
    await deps.run("launchctl", bootoutArgs(uid))
  deps.fs.mkdir(paths.logDir)
  deps.fs.writeFile(paths.plistPath, plist(deps, config))
  const run = await deps.run("launchctl", bootstrapArgs(uid, paths.plistPath))
  if (run.code !== 0) {
    deps.err(`FAIL: launchctl bootstrap: ${run.stderr.trim() || run.code}`)
    return 1
  }
  deps.out(`ok: ${target(uid)} loaded from ${paths.plistPath}`)
  deps.out(`logs: ${paths.outLog} and ${paths.errLog}`)
  return 0
}

async function uninstall(
  deps: Deps,
  uid: number,
  label: Label = LABEL
): Promise<number> {
  const paths = layout(deps.home, label)
  if (await isLoaded(deps, uid, label)) {
    const run = await deps.run("launchctl", bootoutArgs(uid, label))
    if (run.code !== 0) {
      deps.err(`FAIL: launchctl bootout: ${run.stderr.trim() || run.code}`)
      return 1
    }
  }
  if (deps.fs.exists(paths.plistPath)) deps.fs.remove(paths.plistPath)
  deps.out(`ok: ${target(uid, label)} is not loaded and its plist is gone`)
  return 0
}

async function status(
  deps: Deps,
  uid: number,
  { config }: Base,
  label: Label = LABEL
): Promise<number> {
  let code = 0
  const printed = await deps.run("launchctl", printArgs(uid, label))
  if (printed.code === 0) {
    const job = parsePrint(printed.stdout)
    deps.out(
      `launchd: ${target(uid, label)} state ${job.state ?? "unknown"}, pid ${job.pid ?? "none"}, runs ${job.runs ?? "unknown"}, last exit ${job.lastExit ?? "none"}`
    )
  } else deps.out(`launchd: ${target(uid, label)} is not loaded`)

  const lsof = await deps.run("lsof", [
    "-nP",
    `-iTCP:${config.port}`,
    "-sTCP:LISTEN",
    "-Fpcn",
  ])
  const listening = loopbackOnlyFinding(
    config.port,
    parseListeners(lsof.stdout)
  )
  if (listening.ok) deps.out(`ok: ${listening.message}`)
  else {
    deps.err(`FAIL: ${listening.message}`)
    code = 1
  }

  try {
    const health = await deps.fetch(`${baseUrl(config.port)}/health`)
    if (health.status === 200) deps.out("ok: /health 200")
    else {
      deps.err(`FAIL: /health ${health.status}`)
      code = 1
    }
  } catch (error) {
    deps.err(
      `FAIL: /health: ${error instanceof Error ? error.message : String(error)}`
    )
    code = 1
  }
  return code
}

/** The small model's status, or nothing when there is neither a small model nor its LaunchAgent. */
async function smallStatus(
  deps: Deps,
  uid: number,
  loaded: Loaded
): Promise<number> {
  const id = smallId(deps)
  const installed = deps.fs.exists(layout(deps.home, SMALL_LABEL).plistPath)
  if (id !== undefined) {
    deps.out(`small model: ${id}`)
    const problem = besideSmall(deps, loaded, loaded.profile)
    if (problem !== undefined) {
      deps.err(
        `FAIL: eido runs without the small model, since the main one comes first: ${problem}`
      )
      // The main launcher has stopped it already.
      if (!installed) return 1
    }
    const code = await status(deps, uid, smallBase(deps, loaded), SMALL_LABEL)
    return problem === undefined ? code : 1
  }
  if (installed)
    deps.out(
      `note: ${SMALL_LABEL} is installed but no small model is set; remove it with llama use --small --off`
    )
  return 0
}

function option(
  args: readonly string[],
  name: string
): { ok: true; value: string | undefined } | { ok: false } {
  if (args.length === 0) return { ok: true, value: undefined }
  if (args.length === 2 && args[0] === name) return { ok: true, value: args[1] }
  return { ok: false }
}

async function fetchCommand(
  deps: Deps,
  base: Base,
  args: readonly string[]
): Promise<number> {
  const buildOnly = args.length === 1 && args[0] === "--build-only"
  if (buildOnly) {
    if (!(await fetchBuild(deps, base.lock, base.config))) return 1
    deps.out(`ok: ${base.lock.llamaCppBuild} is installed`)
    return 0
  }
  const model = option(args, "--model")
  if (!model.ok) {
    deps.err(USAGE)
    return 2
  }
  const profile = selectProfile(base.lock, model.value ?? activeId(deps, base))
  deps.out(`profile ${profile.id}: ${profile.model} ${profile.quantization}`)
  if (!(await fetchBuild(deps, base.lock, base.config))) return 1
  // Before the file arrives, since with nothing chosen it could become the active model by arriving.
  const running = recordActive(deps, base)
  if (running !== undefined && running !== profile.id)
    deps.out(
      `note: this download does not change the active model; llama use ${profile.id} does`
    )
  if (!(await fetchModel(deps, profile, base.config))) return 1
  // And after it, for a machine that had no model to run until now.
  recordActive(deps, base)
  deps.out(
    `ok: ${base.lock.llamaCppBuild} and profile ${profile.id} are installed`
  )
  return 0
}

export type DiskState =
  | { kind: "present" }
  | { kind: "missing" }
  | { kind: "wrong_size"; bytes: number }

/** Present when a file of the pinned size is there; the hash is checked by verify and launch. */
async function diskOf(
  deps: Pick<Deps, "probe">,
  path: string,
  size: number
): Promise<DiskState> {
  const actual = await deps.probe.size(path)
  if (actual === undefined) return { kind: "missing" }
  return actual === size
    ? { kind: "present" }
    : { kind: "wrong_size", bytes: actual }
}

function describeDisk(disk: DiskState): string {
  switch (disk.kind) {
    case "present":
      return "on disk"
    case "missing":
      return "not on disk"
    case "wrong_size":
      return `wrong size (${disk.bytes} bytes)`
  }
}

export type ProfileRow = {
  profile: ModelProfile
  disk: DiskState
  verified: boolean
  isDefault: boolean
}

/** Every profile with its file's state on disk and whether it is verified here, and the active id. */
export async function profileRows(
  deps: Deps,
  base: Base
): Promise<{ active: string; rows: ProfileRow[] }> {
  const rows: ProfileRow[] = []
  for (const profile of base.lock.profiles)
    rows.push({
      profile,
      disk: await diskOf(
        deps,
        modelPathOf(profile, base.config.modelDir, base.config.join),
        profile.size
      ),
      verified: isVerified(deps, base, profile),
      isDefault: profile.id === base.lock.defaultProfile,
    })
  return { active: activeId(deps, base), rows }
}

async function list(deps: Deps, base: Base): Promise<number> {
  const { active, rows } = await profileRows(deps, base)
  const small = smallId(deps)
  for (const { profile, disk, verified, isDefault } of rows) {
    const notes = [
      describeDisk(disk),
      verified ? "verified" : "unverified",
      ...(profile.origin === "user" ? ["added"] : []),
      ...(isDefault ? ["default"] : []),
      ...(profile.id === active ? ["active"] : []),
      ...(profile.id === small ? ["small"] : []),
    ]
    deps.out(
      `${profile.id === active ? "*" : " "} ${profile.id}: ${profile.model} ${profile.quantization}, ${notes.join(", ")}`
    )
  }
  if (!rows.some((row) => row.profile.id === active)) {
    deps.err(
      `FAIL: the active profile ${JSON.stringify(active)} is not in model.lock; run llama use with one of the ids above`
    )
    return 1
  }
  if (small !== undefined && !rows.some((row) => row.profile.id === small)) {
    deps.err(
      `FAIL: the small model ${JSON.stringify(small)} is not in model.lock; run llama use --small with one of the ids above`
    )
    return 1
  }
  return 0
}

/** Whether launch would run this profile: its file is on disk and it is verified. Says why not. */
async function usable(
  deps: Deps,
  base: Base,
  profile: ModelProfile
): Promise<boolean> {
  const path = modelPathOf(profile, base.config.modelDir, base.config.join)
  const disk = await diskOf(deps, path, profile.size)
  if (disk.kind !== "present") {
    deps.err(
      `FAIL: ${path} is ${describeDisk(disk)}; run llama fetch --model ${profile.id} first`
    )
    return false
  }
  if (!isVerified(deps, base, profile)) {
    deps.err(unverified(base, profile))
    return false
  }
  return true
}

/** Writes a profile id to the settings file; an empty one clears the key. */
function writeModelSetting(
  deps: Deps,
  key: typeof MODEL_KEY | typeof SMALL_MODEL_KEY,
  id: string
): void {
  const settingsPath = settingsPathOf(deps)
  writeStackSetting(
    deps.settings,
    settingsPath,
    key,
    id,
    platformOf(deps.platform.os)
  )
  deps.out(
    id === ""
      ? `ok: ${key} is not set in ${settingsPath}`
      : `ok: ${key}=${id} in ${settingsPath}`
  )
  const exported = envValue(deps.env, key)
  if (exported !== undefined && exported !== id)
    deps.out(
      `note: ${key}=${exported} is exported in this shell and wins over the file here`
    )
}

/** `use ID`, `use ID --small` and `use --small --off`, flags in any order. */
async function useCommand(
  deps: Deps,
  base: Base,
  args: readonly string[]
): Promise<number> {
  const flags = args.filter((arg) => arg.startsWith("--"))
  const [id, ...more] = args.filter((arg) => !arg.startsWith("--"))
  const small = flags.includes("--small")
  const off = flags.includes("--off")
  const known = flags.length === (small ? 1 : 0) + (off ? 1 : 0)
  if (known && more.length === 0) {
    if (id !== undefined && !off)
      return small ? useSmall(deps, base, id) : use(deps, base, id)
    if (id === undefined && small && off) return smallOff(deps)
  }
  deps.err(USAGE)
  return 2
}

async function use(deps: Deps, base: Base, id: string): Promise<number> {
  const profile = selectProfile(base.lock, id)
  if (!(await usable(deps, base, profile))) return 1
  // A small id the lock does not know cannot run, so it takes no memory.
  const small = base.lock.profiles.find((p) => p.id === smallId(deps))
  if (small !== undefined && refusePair(deps, profile, small)) return 1
  writeModelSetting(deps, MODEL_KEY, profile.id)

  const uid = deps.platform.os === "darwin" ? deps.uid : undefined
  if (uid === undefined) {
    deps.out(
      `no LaunchAgent on this platform (${SERVICE_ISSUE}); stop and rerun llama launch to load ${profile.id}`
    )
    return 0
  }
  if (!(await isLoaded(deps, uid, LABEL))) {
    deps.out(`${target(uid)} is not installed; nothing to restart`)
    return 0
  }
  const run = await deps.run("launchctl", kickstartArgs(uid))
  if (run.code !== 0) {
    deps.err(`FAIL: launchctl kickstart: ${run.stderr.trim() || run.code}`)
    return 1
  }
  deps.out(`ok: restarted ${target(uid)}; it verifies and loads ${profile.id}`)
  return 0
}

/**
 * Loads the small model's agent: restarts it when it is loaded from this same plist, else writes the
 * plist and bootstraps it.
 */
async function loadSmallAgent(
  deps: Deps,
  uid: number,
  config: LlamaConfig
): Promise<boolean> {
  const paths = layout(deps.home, SMALL_LABEL)
  const text = buildPlist({
    home: deps.home,
    node: deps.node,
    launcher: deps.launcher,
    env: smallLaunchEnv(config),
    label: SMALL_LABEL,
  })
  if (await isLoaded(deps, uid, SMALL_LABEL)) {
    const same =
      deps.fs.exists(paths.plistPath) && deps.readText(paths.plistPath) === text
    if (same) {
      const run = await deps.run("launchctl", kickstartArgs(uid, SMALL_LABEL))
      if (run.code === 0) return true
      deps.err(`FAIL: launchctl kickstart: ${run.stderr.trim() || run.code}`)
      return false
    }
    await deps.run("launchctl", bootoutArgs(uid, SMALL_LABEL))
    await waitUnloaded(deps, uid, SMALL_LABEL)
  }
  deps.fs.mkdir(paths.logDir)
  deps.fs.writeFile(paths.plistPath, text)
  const run = await deps.run("launchctl", bootstrapArgs(uid, paths.plistPath))
  if (run.code === 0) return true
  deps.err(`FAIL: launchctl bootstrap: ${run.stderr.trim() || run.code}`)
  return false
}

type SmallBefore = { id: string | undefined; plist: string | undefined }

/**
 * Puts the small model's setting and LaunchAgent back to what they were before a start that failed.
 * Core and the stack take the setting as the sign that the server is there, and launchd would start
 * a plist left behind at every login, and again every 10 seconds.
 */
async function restoreSmall(
  deps: Deps,
  uid: number,
  { id, plist }: SmallBefore
): Promise<void> {
  writeModelSetting(deps, SMALL_MODEL_KEY, id ?? "")
  const { plistPath } = layout(deps.home, SMALL_LABEL)
  if (id === undefined || plist === undefined) {
    if (deps.fs.exists(plistPath)) deps.fs.remove(plistPath)
    if (!(await isLoaded(deps, uid, SMALL_LABEL))) return
    const run = await deps.run("launchctl", bootoutArgs(uid, SMALL_LABEL))
    if (run.code !== 0)
      deps.err(
        `FAIL: launchctl bootout: ${run.stderr.trim() || run.code}; run llama use --small --off`
      )
    return
  }
  if (!deps.fs.exists(plistPath) || deps.readText(plistPath) !== plist)
    deps.fs.writeFile(plistPath, plist)
  if (
    (await isLoaded(deps, uid, SMALL_LABEL)) ||
    (await deps.run("launchctl", bootstrapArgs(uid, plistPath))).code === 0
  )
    deps.out(`note: ${id} stays the small model`)
  else
    deps.err(
      `FAIL: ${id} stays the small model, but its server does not run; run llama use ${id} --small`
    )
}

/** What makes core read the small port again. In the split plane the port is also in its firewall. */
function coreRestart(deps: Deps): string {
  return planeOf(stackEnv(deps)) === "split"
    ? 'run the plane plan again and apply it (infra/plane-split.md, "Update")'
    : "restart core (Restart both on the health card, or pnpm stack:stop, then pnpm stack:prod --background)"
}

async function useSmall(deps: Deps, base: Base, id: string): Promise<number> {
  const profile = selectProfile(base.lock, id)
  if (!(await usable(deps, base, profile))) return 1
  const main = selectProfile(base.lock, savedActiveId(deps, base))
  // The model named in this shell, when there is one, and the one launchd's server runs.
  for (const other of new Set([
    selectProfile(base.lock, activeId(deps, base)),
    main,
  ]))
    if (refusePair(deps, other, profile)) return 1
  if (refuseSmallPort(deps, base)) return 1
  const { config } = smallBase(deps, base)
  // launchd would restart a launcher with no server to run, over and over.
  if (!deps.fs.exists(config.binary)) {
    deps.err(
      `FAIL: no llama-server at ${config.binary}; see infra/llama-server.md`
    )
    return 1
  }
  const { plistPath, outLog, errLog } = layout(deps.home, SMALL_LABEL)
  // The saved id alone: one exported in this shell was never in the file.
  const before: SmallBefore = {
    id: savedSetting(deps, SMALL_MODEL_KEY),
    plist: deps.fs.exists(plistPath) ? deps.readText(plistPath) : undefined,
  }
  recordActive(deps, base)
  writeModelSetting(deps, SMALL_MODEL_KEY, profile.id)
  if (envValue(deps.env, SMALL_PORT_KEY) !== undefined)
    deps.out(
      `note: ${SMALL_PORT_KEY} is exported in this shell; the LaunchAgent and the stack read it from ${settingsPathOf(deps)}`
    )

  const uid = deps.platform.os === "darwin" ? deps.uid : undefined
  if (uid === undefined)
    deps.out(
      `no LaunchAgent on this platform (${SERVICE_ISSUE}); run llama launch --small in a terminal of its own to serve ${profile.id}`
    )
  else {
    let started = false
    try {
      started = await loadSmallAgent(deps, uid, config)
    } finally {
      if (!started) await restoreSmall(deps, uid, before)
    }
    if (!started) return 1
    deps.out(
      `ok: started ${target(uid, SMALL_LABEL)}; it verifies and loads ${profile.id} beside ${main.id}`
    )
    deps.out(`logs: ${outLog} and ${errLog}`)
  }
  deps.out(
    before.id === undefined
      ? `next: ${coreRestart(deps)}, so eido finds the small model and gives it the short jobs`
      : `eido needs no restart if it already runs with a small model; otherwise ${coreRestart(deps)}`
  )
  return 0
}

async function smallOff(deps: Deps): Promise<number> {
  const before = smallId(deps)
  const uid = deps.platform.os === "darwin" ? deps.uid : undefined
  if (uid === undefined)
    deps.out(
      `no LaunchAgent on this platform (${SERVICE_ISSUE}); stop llama launch --small where it runs`
    )
  else {
    const code = await uninstall(deps, uid, SMALL_LABEL)
    if (code !== 0) return code
  }
  writeModelSetting(deps, SMALL_MODEL_KEY, "")
  if (before !== undefined)
    deps.out(
      `next: ${coreRestart(deps)}. Until then eido still tries the small model first, then uses the main one`
    )
  return 0
}

/** `--name value` pairs after the positional arguments; undefined on an unknown or repeated flag. */
function flagValues(
  args: readonly string[],
  names: readonly string[]
): Map<string, string> | undefined {
  const values = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i] ?? ""
    const value = args[i + 1]
    if (!names.includes(name) || value === undefined || values.has(name))
      return undefined
    values.set(name, value)
  }
  return values
}

async function add(
  deps: Deps,
  base: Base,
  args: readonly string[]
): Promise<number> {
  const [repo, path, ...rest] = args
  const flags = flagValues(rest, ["--revision", "--id", "--marker", "--kwargs"])
  if (repo === undefined || path === undefined || flags === undefined) {
    deps.err(USAGE)
    return 2
  }
  const file = await hubFile(deps.fetch, repo, path, flags.get("--revision"))
  const section = profileSection(file, {
    id: flags.get("--id"),
    marker: flags.get("--marker"),
    kwargs: flags.get("--kwargs"),
  })
  const { profilesPath, stackDir } = base.config
  const before = deps.fs.exists(profilesPath) ? deps.readText(profilesPath) : ""
  const text =
    before === "" ? section : `${before.replace(/\n*$/, "\n\n")}${section}`
  // Parse the whole file first, so a bad flag or a clash with model.lock writes nothing.
  const profiles = parseUserProfiles(text, profilesPath)
  const added = profiles.at(-1)
  if (added === undefined) throw new Error(`${profilesPath} gained no profile`)
  const lock = {
    ...base.lock,
    profiles: base.lock.profiles.filter((p) => p.origin === "lock"),
  }
  withUserProfiles(lock, profiles, profilesPath)
  deps.fs.mkdir(stackDir)
  deps.fs.writeFile(profilesPath, text)
  deps.out(
    `ok: added profile ${added.id} (${file.repo} ${file.path} at ${file.revision}, ${file.size} bytes, sha256 ${file.sha256}) to ${profilesPath}`
  )
  deps.out("next:")
  deps.out(`  llama fetch --model ${added.id}`)
  deps.out(`  llama check-template --model ${added.id}`)
  deps.out("  then run the model eval (#28) before relying on it")
  return 0
}

export async function main(
  argv: readonly string[],
  deps: Deps
): Promise<number> {
  const [command, ...rest] = argv
  try {
    return await run(command, rest, deps)
  } catch (error) {
    deps.err(`FAIL: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

async function run(
  command: string | undefined,
  rest: readonly string[],
  deps: Deps
): Promise<number> {
  switch (command) {
    case "uninstall": {
      const uid = launchdUid(deps, command)
      return uid === undefined ? 1 : uninstall(deps, uid)
    }
    case "verify-archive":
      return verifyArchive(deps, loadBase(deps), rest[0])
    case "fetch":
      return fetchCommand(deps, loadBase(deps), rest)
    case "list":
      return list(deps, loadBase(deps))
    case "use":
      return useCommand(deps, loadBase(deps), rest)
    case "add":
      return add(deps, loadBase(deps), rest)
    case "check-template":
      return checkTemplate(deps, loadBase(deps), rest)
    case "verify":
    case "launch":
    case "start":
    case "plan":
    case "status":
      break
    case "install":
      if (deps.platform.os !== "darwin")
        return fetchCommand(deps, loadBase(deps), rest)
      break
    default:
      deps.err(USAGE)
      return 2
  }
  const base = loadBase(deps)
  if ((command === "launch" || command === "start") && rest.length > 0) {
    if (rest.length === 1 && rest[0] === "--small")
      return launchSmall(deps, base)
    deps.err(USAGE)
    return 2
  }
  const loaded = withProfile(
    base,
    selectProfile(base.lock, activeId(deps, base))
  )
  switch (command) {
    case "verify":
      return (await verify(deps, loaded)) ? 0 : 1
    case "launch":
    case "start":
      try {
        recordActive(deps, base)
      } catch (error) {
        // A record that cannot be written now is written at the next start.
        deps.out(
          `note: the active model was not written down: ${error instanceof Error ? error.message : String(error)}`
        )
      }
      return launch(deps, loaded, () => makeRoom(deps, base, loaded.profile))
  }
  const uid = launchdUid(deps, command)
  if (uid === undefined) return 1
  switch (command) {
    case "plan":
      deps.out(`# ${layout(deps.home).plistPath}`)
      deps.out(plist(deps, loaded.config))
      deps.out(
        `launchctl ${bootstrapArgs(uid, layout(deps.home).plistPath).join(" ")}`
      )
      return 0
    case "install":
      return install(deps, uid, loaded)
    case "status":
      return Math.max(
        await status(deps, uid, loaded),
        await smallStatus(deps, uid, loaded)
      )
  }
}
