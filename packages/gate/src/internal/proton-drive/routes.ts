import type { DatabaseSync } from "node:sqlite"
import {
  validateGateProtonDriveCompletion,
  validateGateProtonDriveListRequest,
  validateGateProtonDriveReadRequest,
  validateGateProtonDriveRequest,
} from "@eido/schemas"
import type {
  GateProtonDriveContent,
  GateProtonDriveFolders,
  GateProtonDriveListing,
  GateProtonDrivePrepared,
  GateProtonDriveSaved,
  GateProtonDriveSettings,
  GateProtonDriveView,
} from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { controlRefusal } from "../control-approvals"
import type { Seen } from "../health/seen"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { OwnerTableInvalid, SettingStale } from "../owner-table"
import { invalid, jsonBody } from "../phone/shared"
import type { Vault } from "../vault/vault"
import type { WebAuthnConfig } from "../webauthn"
import { linkFor, nextLinks, saveLinks, storedLinks } from "./links"
import { DriveError } from "./reader"
import type { DriveFailure, DriveReader } from "./reader"
import { DRIVE_TARGET, driveSettings } from "./settings"

// Proton Drive over the gate's sockets (ADR 0022). On the phone listener the owner signs the
// folders and can look at what a link shows. On the data-plane socket core can ask for a signed
// folder's listing and for one file in it, by id; it is never given a link. Every opening is
// audited, and there is no route that changes anything in Drive.

export type DriveRouteState = {
  db: DatabaseSync
  vault?: Vault
  webAuthn?: WebAuthnConfig
  drive?: DriveReader
  /** Keeps how each folder's last read went. */
  seen?: Pick<Seen, "drive">
}

const MESSAGES: Readonly<Record<DriveFailure, string>> = {
  bad_link: "that is not a Proton Drive share link",
  link_refused:
    "Proton did not open the link: it is gone, has expired or needs its password",
  not_view_only: "the link lets people edit, so eido will not use it",
  not_a_folder: "the link is not to a folder",
  not_listed: "the file is not in the folder any more",
  too_large: "the file is too large",
  unreadable: "it could not be decrypted",
  unreachable: "Proton Drive did not answer",
  rate_limited: "Proton Drive asked for fewer requests",
  too_many_requests: "Proton Drive's answers did not end",
  not_a_read: "the request was not a read",
  no_link: "the vault does not hold the folder's link",
  timeout: "Proton Drive did not answer in time",
  reader_failed: "the Proton Drive reader stopped",
}

const failed = (error: unknown): Reply => {
  const code = error instanceof DriveError ? error.code : "reader_failed"
  return apiError(code === "timeout" ? 504 : 503, "unavailable", MESSAGES[code])
}

const ABOUT_ONE_FILE: readonly DriveFailure[] = [
  "not_listed",
  "too_large",
  "unreadable",
]

/** 404 when it is about this one file, so core goes on to the next; otherwise as `failed`. */
const fileFailed = (error: unknown): Reply =>
  error instanceof DriveError && ABOUT_ONE_FILE.includes(error.code)
    ? apiError(404, "not_found", MESSAGES[error.code])
    : failed(error)

function seenRead(
  seen: DriveRouteState["seen"],
  id: string,
  outcome: DriveFailure | "ok"
): void {
  const last = seen?.drive.get(id)
  seen?.drive.set(id, {
    // Reading a file after the listing does not make the listing whole.
    partly: outcome === "ok" && last?.partly === true,
    outcome,
    times: last?.outcome === outcome ? last.times + 1 : 1,
  })
}

/** Runs a read of one signed folder and audits it with a word for how it went. */
async function withFolder<T>(
  state: DriveRouteState,
  actor: "approver" | "data-plane",
  op: "list" | "read",
  id: string,
  work: (
    drive: DriveReader,
    link: Parameters<DriveReader["list"]>[0]
  ) => Promise<T>
): Promise<T | undefined> {
  const folder = driveSettings
    .approved(state.db)
    .folders.find((known) => known.id === id)
  if (folder === undefined) return undefined
  let failure: DriveFailure | undefined
  try {
    if (state.vault === undefined || state.drive === undefined)
      throw new DriveError("no_link")
    const link = linkFor(folder, await storedLinks(state.vault))
    if (link === undefined) throw new DriveError("no_link")
    return await work(state.drive, link)
  } catch (error) {
    failure = error instanceof DriveError ? error.code : "reader_failed"
    throw error
  } finally {
    // A failure of one file says nothing about the folder.
    if (failure === undefined || !ABOUT_ONE_FILE.includes(failure))
      seenRead(state.seen, id, failure ?? "ok")
    append(state.db, {
      actor,
      action:
        failure === undefined ? `drive.${op}` : `drive.${op}.failed.${failure}`,
      target: id,
      detailHash: payloadHash({
        op,
        token: folder.token,
        outcome: failure ?? "ok",
      }),
    })
  }
}

/** `GET /proton-drive`. A vault that cannot be read is 503, not "no link stored". */
export async function getDrive(state: DriveRouteState): Promise<Reply> {
  let settings: GateProtonDriveSettings = { folders: [] }
  let verified = true
  try {
    settings = driveSettings.approved(state.db)
  } catch {
    verified = false
  }
  try {
    const links =
      state.vault === undefined ? {} : await storedLinks(state.vault)
    const body: GateProtonDriveView = {
      verified,
      settings,
      locked: settings.folders
        .filter((folder) => linkFor(folder, links) === undefined)
        .map(({ id }) => id),
    }
    return { status: 200, body }
  } catch {
    return apiError(503, "unavailable", "the stored links cannot be checked")
  }
}

/** `POST /proton-drive/prepare`: the ceremony over exactly these folders. */
export async function prepareDriveRoute(
  request: GateRequest,
  state: DriveRouteState
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateProtonDriveRequest(parsed.value)
  if (!checked.ok)
    return invalid("Proton Drive folders and what they replace", checked.errors)
  try {
    const { settings, replaces } = checked.value
    const prepared = driveSettings.prepare(state.db, settings, replaces)
    const body: GateProtonDrivePrepared = {
      id: prepared.id,
      purpose: "policy.set",
      target: DRIVE_TARGET,
      payloadHash: prepared.payloadHash,
      nonce: prepared.nonce,
      challenge: prepared.challenge,
      settings: prepared.value,
    }
    return { status: 200, body }
  } catch (error) {
    if (error instanceof OwnerTableInvalid)
      return apiError(400, "invalid_request", error.message)
    if (error instanceof SettingStale)
      return apiError(409, "stale", error.message)
    return apiError(503, "unavailable", "the change could not be prepared")
  }
}

/**
 * `POST /proton-drive/complete`: stores the folders only inside a verified, single-use passkey
 * assertion over exactly these folders, then their links. A removed folder's link is deleted.
 */
export async function completeDriveRoute(
  request: GateRequest,
  state: DriveRouteState
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const completion = validateGateProtonDriveCompletion(parsed.value)
  // The schema's own errors could quote the body, which can hold a link's secret.
  if (!completion.ok)
    return apiError(
      400,
      "invalid_request",
      "the request must contain settings, secrets and authorization"
    )
  const { settings, secrets, authorization } = completion.value
  if (state.vault === undefined)
    return apiError(503, "unavailable", "the gate has no vault configured")
  if (state.webAuthn === undefined)
    return apiError(503, "unavailable", "WebAuthn is unavailable")
  let next: ReturnType<typeof nextLinks>
  try {
    next = nextLinks(settings.folders, await storedLinks(state.vault), secrets)
  } catch {
    return apiError(503, "unavailable", "the stored links cannot be checked")
  }
  if (next.missing.length > 0)
    return apiError(400, "invalid_request", "a folder has no link")
  try {
    driveSettings.set(state.db, settings, {
      config: state.webAuthn,
      request: authorization,
    })
  } catch (error) {
    if (error instanceof OwnerTableInvalid)
      return apiError(400, "invalid_request", error.message)
    return controlRefusal(
      error,
      apiError(409, "already_decided", "the change was refused")
    )
  }
  // A folder that is no longer signed is not left open in the reader.
  state.drive?.close()
  try {
    await saveLinks(state.vault, next.links)
  } catch {
    // The page reads `locked` again, so the owner sees which folders have no link.
    return apiError(503, "unavailable", "the vault did not take the change")
  }
  const body: GateProtonDriveSaved = { saved: true }
  return { status: 200, body }
}

/** Closes the reader and forgets the links of folders that are no longer in force. */
export async function settleLinks(
  state: Pick<DriveRouteState, "vault" | "drive">,
  settings: GateProtonDriveSettings
): Promise<void> {
  state.drive?.close()
  if (state.vault === undefined) return
  const { links } = nextLinks(
    settings.folders,
    await storedLinks(state.vault),
    []
  )
  await saveLinks(state.vault, links)
}

async function listRoute(
  request: GateRequest,
  state: DriveRouteState,
  actor: "approver" | "data-plane"
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateProtonDriveListRequest(parsed.value)
  if (!checked.ok)
    return apiError(400, "invalid_request", "the request must name a folder")
  try {
    const listing: GateProtonDriveListing | undefined = await withFolder(
      state,
      actor,
      "list",
      checked.value.folder,
      (drive, link) => drive.list(link)
    )
    const read = state.seen?.drive.get(checked.value.folder)
    if (listing !== undefined && read !== undefined)
      read.partly = listing.truncated || listing.unreadable > 0
    return listing === undefined
      ? apiError(403, "forbidden", "the folder is not signed")
      : { status: 200, body: listing }
  } catch (error) {
    return failed(error)
  }
}

/** `POST /proton-drive/look`: what a signed folder's link shows now, for the owner. */
export const lookDriveRoute = (
  request: GateRequest,
  state: DriveRouteState
): Promise<Reply> => listRoute(request, state, "approver")

/** The data-plane routes; undefined for any other request. */
export async function driveDataRoute(
  request: GateRequest,
  state: DriveRouteState
): Promise<Reply | undefined> {
  if (request.method === "GET" && request.path === "/proton-drive/folders") {
    try {
      const body: GateProtonDriveFolders = {
        folders: driveSettings
          .approved(state.db)
          .folders.map(({ id, name }) => ({ id, name })),
      }
      return { status: 200, body }
    } catch {
      return apiError(503, "unavailable", "the folders cannot be verified")
    }
  }
  if (request.method !== "POST") return undefined
  if (request.path === "/proton-drive/list")
    return listRoute(request, state, "data-plane")
  if (request.path !== "/proton-drive/read") return undefined
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateProtonDriveReadRequest(parsed.value)
  if (!checked.ok)
    return apiError(400, "invalid_request", "the request must name a file")
  try {
    const contentBase64 = await withFolder(
      state,
      "data-plane",
      "read",
      checked.value.folder,
      (drive, link) => drive.read(link, checked.value.file)
    )
    if (contentBase64 === undefined)
      return apiError(403, "forbidden", "the folder is not signed")
    const body: GateProtonDriveContent = { contentBase64 }
    return { status: 200, body }
  } catch (error) {
    return fileFailed(error)
  }
}
