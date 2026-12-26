// The AI model on this Mac: the program that runs it and the model's file, each against its pin in
// infra/model.lock, whether it answers, who chose it, and the second, smaller model beside it. eido
// starts without a model (#648); it does not start with one that is not the pinned one.
import { fact } from "@eido/schemas"

import {
  buildConfig,
  lockPathFrom,
  USER_PROFILES_FILE,
  type LlamaConfig,
} from "../../llama/config.ts"
import { LABEL, layout, SMALL_LABEL, type Label } from "../../llama/launchd.ts"
import {
  modelPathOf,
  parseLock,
  parseUserProfiles,
  selectProfile,
  unchosenProfile,
  withUserProfiles,
  type ModelLock,
  type ModelProfile,
} from "../../llama/lock.ts"
import { pairProblem } from "../../llama/memory.ts"
import { verifyBuild, verifyModel } from "../../llama/verify.ts"
import { pathsFor, smallLlamaPortOf, stackDirOf } from "../config.ts"
import {
  nearestExisting,
  setting,
  type Found,
  type HostOptions,
  type HostProbe,
} from "./probe.ts"

/** model.lock plus the profiles `llama add` wrote. */
function lockOf(probe: HostProbe, text: string): ModelLock {
  const base = parseLock(text)
  const profilesPath = pathsFor(probe.platform).join(
    stackDirOf(probe.platform, probe.env, probe.home),
    USER_PROFILES_FILE
  )
  const user = probe.files.read(profilesPath)
  return user === undefined
    ? base
    : withUserProfiles(
        base,
        parseUserProfiles(user, profilesPath),
        profilesPath
      )
}

type Setup = { lock: ModelLock; profile: ModelProfile; config: LlamaConfig }

const isThere = (probe: HostProbe, path: string): boolean =>
  probe.files.stat(path)?.isFile === true

/**
 * Whether the model that runs is the one eido suggests, the one it suggested before, or another. The
 * id in stack.env does not say that the owner chose it: the launcher writes down what it finds.
 */
const choiceFact = ({ lock, profile }: Setup): Found => ({
  fact: fact(
    "model.choice",
    profile.id === lock.defaultProfile
      ? "suggested"
      : profile.id === lock.formerDefaultProfile
        ? "before"
        : "yours"
  ),
  technical: `the profile is ${profile.id}, the default ${lock.defaultProfile}`,
})

/** Why the file at `path` is not the profile's, or undefined when it is. */
async function fileProblem(
  probe: HostProbe,
  options: Pick<HostOptions, "kind">,
  path: string,
  profile: ModelProfile
): Promise<string | undefined> {
  const size = probe.files.stat(path)?.size
  if (options.kind === "full") {
    const checked = await verifyModel(path, profile, {
      size: () => Promise.resolve(size),
      sha256: probe.sha256,
      now: probe.now,
    })
    return checked.ok ? undefined : checked.message
  }
  return size === profile.size
    ? undefined
    : `${path}: size mismatch: expected ${profile.size} bytes, actual ${String(size)}`
}

/** What a download leaves free, so the databases beside it can still be written. */
const SPARE_BYTES = 1024 ** 3

async function fileFact(
  probe: HostProbe,
  options: Pick<HostOptions, "kind">,
  { lock, profile, config }: Setup
): Promise<Found> {
  const build = await verifyBuild(config.binary, lock, probe.exec)
  if (!build.ok)
    return {
      fact: fact("model.file", "no-engine"),
      technical: build.message,
      stopsStart: true,
    }
  const path = modelPathOf(profile, config.modelDir, config.join)
  if (!isThere(probe, path)) {
    const free = probe.freeBytes(nearestExisting(probe, config.modelDir))
    // While it is being downloaded, what has come already takes up its own room.
    const missing =
      profile.size - (probe.files.stat(`${path}.partial`)?.size ?? 0)
    return free !== undefined && free < missing + SPARE_BYTES
      ? {
          fact: fact(
            "model.file",
            "no-room",
            `${(profile.size / 1e9).toFixed(0)} GB`
          ),
          technical: `no model file at ${path}, and ${String(free)} bytes free for ${String(missing)}`,
        }
      : {
          fact: fact("model.file", "missing"),
          technical: `no model file at ${path}`,
        }
  }
  const problem = await fileProblem(probe, options, path, profile)
  return problem === undefined
    ? {
        fact: fact("model.file", "ready"),
        technical: `${lock.llamaCppBuild} and profile ${profile.id} match the pin${options.kind === "full" ? "" : " (size only)"}`,
      }
    : {
        fact: fact("model.file", "damaged"),
        technical: problem,
        stopsStart: true,
      }
}

/** What /health on `port` answers: nothing when nobody listens, 503 while the model is loading. */
async function serverState(
  probe: HostProbe,
  port: number,
  label: Label
): Promise<{
  code: "answering" | "loading" | "stopped" | "not-set-up"
  technical: string
}> {
  const health = `http://127.0.0.1:${port}/health`
  let status: number | undefined
  try {
    status = (await probe.fetch(health)).status
  } catch {
    status = undefined
  }
  const technical = `${health} ${status === undefined ? "does not answer" : `answers ${status}`}`
  if (status === 200) return { code: "answering", technical }
  if (status === 503) return { code: "loading", technical }
  return probe.platform === "darwin" &&
    !probe.files.exists(layout(probe.home, label).plistPath)
    ? { code: "not-set-up", technical }
    : { code: "stopped", technical }
}

async function serverFact(probe: HostProbe, port: number): Promise<Found> {
  const { code, technical } = await serverState(probe, port, LABEL)
  return { fact: fact("model.server", code), technical }
}

/** The second, smaller model, when `EIDO_LLAMA_SMALL_MODEL` names one. It never stops a start. */
async function smallFact(
  probe: HostProbe,
  options: Pick<HostOptions, "kind">,
  { lock, profile: main, config }: Setup
): Promise<Found> {
  const id = setting(probe.env, "EIDO_LLAMA_SMALL_MODEL")
  if (id === undefined) return { fact: fact("model.small", "off") }
  const small = lock.profiles.find((profile) => profile.id === id)
  if (small === undefined)
    return {
      fact: fact("model.small", "not-usable"),
      technical: `the small model ${JSON.stringify(id)} is not a profile`,
    }
  // The launcher refuses such a pair, so a server that is out for this reason stays out.
  const pair = pairProblem(main, small, probe.totalMemory)
  if (pair !== undefined)
    return {
      fact: fact("model.small", small.id === main.id ? "same" : "no-memory"),
      technical: pair,
    }
  const path = modelPathOf(small, config.modelDir, config.join)
  const problem = isThere(probe, path)
    ? await fileProblem(probe, options, path, small)
    : `no model file at ${path}`
  if (problem !== undefined)
    return { fact: fact("model.small", "not-usable"), technical: problem }
  const { code, technical } = await serverState(
    probe,
    smallLlamaPortOf(probe.env),
    SMALL_LABEL
  )
  return { fact: fact("model.small", code), technical }
}

/** model.lock, the profile this Mac runs and where its files are; throws when they do not fit. */
function setupOf(probe: HostProbe): Setup {
  const defaultLock = pathsFor(probe.platform).join(
    probe.repoRoot,
    "infra",
    "model.lock"
  )
  const lock = lockOf(
    probe,
    probe.files.read(lockPathFrom(probe.env, defaultLock)) ?? ""
  )
  // The arch only names the release asset, which no check picks.
  const config = buildConfig(probe.env, probe.home, defaultLock, lock, {
    os: probe.platform,
    arch: process.arch,
  })
  const id =
    setting(probe.env, "EIDO_LLAMA_MODEL") ??
    unchosenProfile(
      lock,
      (profile) =>
        isThere(probe, modelPathOf(profile, config.modelDir, config.join)),
      setting(probe.env, "EIDO_LLAMA_SMALL_MODEL")
    )
  return { lock, config, profile: selectProfile(lock, id) }
}

export async function modelFacts(
  probe: HostProbe,
  options: Pick<HostOptions, "kind">
): Promise<Found[]> {
  let setup: Setup
  try {
    setup = setupOf(probe)
  } catch (error) {
    return [
      {
        fact: fact("model.file", "unknown"),
        technical: (error as Error).message,
        stopsStart: true,
      },
    ]
  }
  const [file, server, small] = await Promise.all([
    fileFact(probe, options, setup),
    serverFact(probe, setup.config.port),
    smallFact(probe, options, setup),
  ])
  return [
    file,
    // Without a model there is nothing to start, and one cause is told once.
    ...(file.fact.code === "ready" ? [server] : []),
    choiceFact(setup),
    small,
  ]
}
