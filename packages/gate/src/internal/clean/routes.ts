import type { DatabaseSync } from "node:sqlite"
import {
  cleanDetails,
  restoreText,
  validateGateCleanDeleteRequest,
  validateGateCleanFindRequest,
  validateGateCleanRestoreRequest,
  validateGateCleanSaveRequest,
} from "@eido/schemas"
import type {
  GateAuditAction,
  GateCleanFound,
  GateCleanRestored,
  GateCleanShares,
} from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { invalid, jsonBody } from "../phone/shared"
import type { Policy } from "../policy"
import { sensitiveWords } from "../sensitivity"
import { CleanStoreError, cleanPreview } from "./store"
import type { CleanStore } from "./store"

// The text cleaner's routes, on the phone listener only: the owner's own signed-in apps clean a
// text and put an answer back together. No assistant tool and no data-plane route reaches them,
// because their answers hold the real details. The text, the details and the answer are never
// logged, and an audit row holds only a text's letters, hashed.

export type CleanState = {
  db: DatabaseSync
  policy: Policy
  clean?: CleanStore
}

const UNAVAILABLE = () =>
  apiError(503, "unavailable", "saved texts can't be read right now")

/** Runs a route over the store; a locked or missing vault is a 503 with nothing of the cause. */
async function withStore(
  state: CleanState,
  run: (store: CleanStore) => Promise<Reply> | Reply
): Promise<Reply> {
  if (state.clean === undefined) return UNAVAILABLE()
  try {
    return await run(state.clean)
  } catch (error) {
    if (error instanceof CleanStoreError)
      return error.code === "full"
        ? apiError(409, "clean_full", "delete a saved text first")
        : apiError(409, "clean_letters_taken", "these letters are taken")
    return UNAVAILABLE()
  }
}

const audit = (
  db: DatabaseSync,
  action: GateAuditAction,
  letters: readonly string[]
) =>
  append(db, {
    actor: "approver",
    action,
    target: "clean",
    detailHash: payloadHash({ letters: [...letters] }),
  })

async function shares(store: CleanStore): Promise<Reply> {
  const body: GateCleanShares = { shares: await store.shares() }
  return { status: 200, body }
}

/** `POST /clean/find`: every private detail of a text, and the letters its stand-ins carry. */
export async function cleanFindRoute(
  request: GateRequest,
  state: CleanState
): Promise<Reply> {
  const json = await jsonBody(request)
  if (!json.ok) return json.reply
  const checked = validateGateCleanFindRequest(json.value)
  if (!checked.ok) return invalid("a text to clean", checked.errors)
  const { text, names, words, letters, numbered } = checked.value
  return withStore(state, (store) => {
    const body: GateCleanFound = {
      letters: letters ?? store.letters(text),
      details: cleanDetails(text, {
        ...sensitiveWords(state.policy.sensitivity),
        ...(names === undefined ? {} : { names }),
        ...(words === undefined ? {} : { words }),
        ...(numbered === undefined ? {} : { numbered }),
      }),
    }
    return { status: 200, body }
  })
}

/** `GET /clean/saved`: the saved texts, newest first, without their details. */
export function cleanSavedRoute(state: CleanState): Promise<Reply> {
  return withStore(state, shares)
}

/** `POST /clean/save`: keeps the way back for one text. */
export async function cleanSaveRoute(
  request: GateRequest,
  state: CleanState
): Promise<Reply> {
  const json = await jsonBody(request)
  if (!json.ok) return json.reply
  const checked = validateGateCleanSaveRequest(json.value)
  if (!checked.ok) return invalid("a text to save", checked.errors)
  return withStore(state, async (store) => {
    await store.save(checked.value)
    audit(state.db, "clean.saved", [checked.value.letters])
    return shares(store)
  })
}

/** `POST /clean/delete`: deletes one saved text at once. */
export async function cleanDeleteRoute(
  request: GateRequest,
  state: CleanState
): Promise<Reply> {
  const json = await jsonBody(request)
  if (!json.ok) return json.reply
  const checked = validateGateCleanDeleteRequest(json.value)
  if (!checked.ok) return invalid("a saved text", checked.errors)
  const { letters } = checked.value
  return withStore(state, (store) => {
    if (store.remove(letters)) audit(state.db, "clean.deleted", [letters])
    return shares(store)
  })
}

/** `POST /clean/restore`: puts the real details back into an answer the owner pasted. */
export async function cleanRestoreRoute(
  request: GateRequest,
  state: CleanState
): Promise<Reply> {
  const json = await jsonBody(request)
  if (!json.ok) return json.reply
  const checked = validateGateCleanRestoreRequest(json.value)
  if (!checked.ok) return invalid("an answer to restore", checked.errors)
  const { text, picked, also, open } = checked.value
  return withStore(state, async (store) => {
    // The text on the screen needs nothing that is saved, so it comes back while that is locked.
    const saved = await store.saved().catch((error: unknown) => {
      if (open === undefined) throw error
      return []
    })
    const gone = store.gone()
    const held = saved.find((one) => one.letters === open?.letters)
    const tables = [
      ...saved.filter((one) => one !== held),
      ...(open === undefined
        ? []
        : [
            {
              letters: open.letters,
              items: [...(held?.items ?? []), ...open.items],
            },
          ]),
    ]
    const restored = restoreText(
      text,
      tables,
      gone.map((one) => one.letters),
      {
        ...(picked === undefined ? {} : { picked }),
        ...(also === undefined ? {} : { also }),
        ...(open === undefined ? {} : { open }),
      }
    )
    const body: GateCleanRestored = {
      ...restored,
      found: restored.found.map(({ letters, back }) => {
        const savedAt = saved.find((one) => one.letters === letters)?.savedAt
        return {
          letters,
          back,
          preview: cleanPreview(
            tables.find((one) => one.letters === letters)?.items ?? []
          ),
          ...(savedAt === undefined ? {} : { savedAt }),
        }
      }),
      others: (await store.shares()).filter((one) =>
        restored.others.includes(one.letters)
      ),
      gone: gone.filter((one) => restored.gone.includes(one.letters)),
    }
    const back = restored.found.filter((one) => one.back > 0)
    if (back.length > 0)
      audit(
        state.db,
        "clean.restored",
        back.map((one) => one.letters)
      )
    return { status: 200, body }
  })
}
