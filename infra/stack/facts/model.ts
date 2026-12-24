// The AI model on this Mac: the program that runs it and the model's file, each against its pin in
// infra/model.lock, and whether it answers. eido starts without a model (#648); it does not start
// with one that is not the pinned one.
import { fact } from "@eido/schemas"

import {
  buildConfig,
  lockPathFrom,
  USER_PROFILES_FILE,
  type LlamaConfig,
} from "../../llama/config.ts"
import { layout } from "../../llama/launchd.ts"
import {
  modelPathOf,
  parseLock,
  parseUserProfiles,
  selectProfile,
  withUserProfiles,
  type ModelLock,
  type ModelProfile,
} from "../../llama/lock.ts"
import { verifyBuild, verifyModel } from "../../llama/verify.ts"
import { pathsFor, stackDirOf } from "../config.ts"
import {
  setting,
  type Found,
  type HostOptions,
  type HostProbe,
} from "./probe.ts"

/** model.lock plus the profiles `llama add` wrote, and the active profile: EIDO_LLAMA_MODEL or the default. */
function activeProfile(
  probe: HostProbe,
  text: string
): { lock: ModelLock; profile: ModelProfile } {
  const base = parseLock(text)
  const profilesPath = pathsFor(probe.platform).join(
    stackDirOf(probe.platform, probe.env, probe.home),
    USER_PROFILES_FILE
  )
  const user = probe.files.read(profilesPath)
  const lock =
    user === undefined
      ? base
      : withUserProfiles(
          base,
          parseUserProfiles(user, profilesPath),
          profilesPath
        )
  const id = setting(probe.env, "EIDO_LLAMA_MODEL") ?? lock.defaultProfile
  return { lock, profile: selectProfile(lock, id) }
}

async function fileFact(
  probe: HostProbe,
  options: Pick<HostOptions, "kind">,
  { lock, profile }: { lock: ModelLock; profile: ModelProfile },
  config: LlamaConfig
): Promise<Found> {
  const build = await verifyBuild(config.binary, lock, probe.exec)
  if (!build.ok)
    return {
      fact: fact("model.file", "no-engine"),
      technical: build.message,
      stopsStart: true,
    }
  const path = modelPathOf(profile, config.modelDir, config.join)
  const stat = probe.files.stat(path)
  if (stat === undefined || !stat.isFile)
    return {
      fact: fact("model.file", "missing"),
      technical: `no model file at ${path}`,
    }
  const problem =
    options.kind === "full"
      ? await verifyModel(path, profile, {
          size: () => Promise.resolve(stat.size),
          sha256: probe.sha256,
          now: probe.now,
        }).then((checked) => (checked.ok ? undefined : checked.message))
      : stat.size === profile.size
        ? undefined
        : `${path}: size mismatch: expected ${profile.size} bytes, actual ${stat.size}`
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

async function serverFact(probe: HostProbe, port: number): Promise<Found> {
  const health = `http://127.0.0.1:${port}/health`
  let status: number | undefined
  try {
    status = (await probe.fetch(health)).status
  } catch {
    status = undefined
  }
  if (status === 200)
    return {
      fact: fact("model.server", "answering"),
      technical: `${health} answers 200`,
    }
  // llama-server answers 503 while it reads the model into memory.
  if (status === 503)
    return {
      fact: fact("model.server", "loading"),
      technical: `${health} answers 503`,
    }
  const technical = `${health} ${status === undefined ? "does not answer" : `answers ${status}`}`
  return probe.platform === "darwin" &&
    !probe.files.exists(layout(probe.home).plistPath)
    ? { fact: fact("model.server", "not-set-up"), technical }
    : { fact: fact("model.server", "stopped"), technical }
}

export async function modelFacts(
  probe: HostProbe,
  options: Pick<HostOptions, "kind">
): Promise<Found[]> {
  const defaultLock = pathsFor(probe.platform).join(
    probe.repoRoot,
    "infra",
    "model.lock"
  )
  let active: { lock: ModelLock; profile: ModelProfile }
  let config: LlamaConfig
  try {
    active = activeProfile(
      probe,
      probe.files.read(lockPathFrom(probe.env, defaultLock)) ?? ""
    )
    // The arch only names the release asset, which no check picks.
    config = buildConfig(probe.env, probe.home, defaultLock, active.lock, {
      os: probe.platform,
      arch: process.arch,
    })
  } catch (error) {
    return [
      {
        fact: fact("model.file", "unknown"),
        technical: (error as Error).message,
        stopsStart: true,
      },
    ]
  }
  const [file, server] = await Promise.all([
    fileFact(probe, options, active, config),
    serverFact(probe, config.port),
  ])
  // Without a model there is nothing to start, and one cause is told once.
  return file.fact.code === "ready" ? [file, server] : [file]
}
