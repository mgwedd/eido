import { validateIntent, validateThingsRestore } from "@eido/schemas"
import type { Intent, ThingsRestore } from "@eido/schemas"
import type {
  UpstreamResult,
  UpstreamWriter,
  WriteRequest,
  WriteTransport,
} from "../executor"
import { THINGS_CONNECTOR } from "./things-routes"
import { thingsDestination } from "./destinations"
import {
  keepsText,
  partsOf,
  readItemState,
  restoreArgv,
  restoreFor,
  stillEidos,
} from "./things-undo"
import type { ItemState } from "./things-undo"
import { payloadHash } from "../canonical"
import { NOT_KEPT_REASON } from "../settled-reasons"
import { WriteRefusedError } from "../executor"
import { SessionBridgeOutcomeUnknownError } from "../session-bridge/client"
import type { ThingsScriptRunner } from "./runner"
import { runThingsScript } from "./runner"

const THINGS_KINDS = [
  "things.add_todo",
  "things.update_todo",
  "things.schedule_todo",
  "things.complete_todo",
  "things.cancel_todo",
  "things.add_project",
] as const

type ThingsKind = (typeof THINGS_KINDS)[number]

function isThingsResult(result: unknown): result is { id: string } {
  return (
    typeof result === "object" &&
    result !== null &&
    "id" in result &&
    typeof result.id === "string"
  )
}

function thingsInverse(kind: ThingsKind, result: unknown): unknown {
  if (kind === "things.add_todo" && isThingsResult(result)) {
    return {
      kind: "things.cancel_todo",
      args: { id: result.id },
    }
  }
  return null
}

/**
 * Things 3's AppleScript dictionary has no "this evening" and no checklist items; only the Things
 * URL scheme does. The URL carries just the title, the evening choice and the checklist; the
 * script opens it only when it has the expected prefix, finds the new item, then sets the
 * remaining fields through AppleScript. Every value is percent-encoded here, in tested code.
 * `add` and `add-project` take no auth token; `update` does, and the gate holds no Things auth
 * token by design (#1005), so This evening is add-only: the schemas reject `evening` on
 * `things.update_todo` and `things.schedule_todo`.
 */
export function thingsAddUrl(
  command: "add" | "add-project",
  fields: {
    readonly title: string
    readonly evening: boolean
    readonly checklist?: readonly string[]
  }
): string {
  const params = [`title=${encodeURIComponent(fields.title)}`]
  if (fields.evening) params.push("when=evening")
  const items = (fields.checklist ?? []).map((item) =>
    item.replace(/\s*[\r\n]+\s*/g, " ")
  )
  if (items.length > 0) {
    params.push(
      `checklist-items=${items.map((item) => encodeURIComponent(item)).join("%0A")}`
    )
  }
  return `things:///${command}?${params.join("&")}`
}

/**
 * What add-todo and add-project print when something fails after the Things URL was opened: the
 * item may already exist, so the write is an unknown outcome, never a clean failure. A fixed
 * marker the script itself prints, never text from Things. It travels as output because the
 * session bridge answers a failed script with a code only and drops its error text.
 */
export const THINGS_OUTCOME_UNKNOWN = "eido:outcome_unknown"

/**
 * A Things id: 22 base-62 characters (Things prints 22; 21 is allowed for a shorter encoding of the
 * same kind). Anything else is not an id Things made, and it must not become an `upstreamRef` or
 * the target of an undo.
 */
const THINGS_ID = /^[A-Za-z0-9]{21,22}$/

/**
 * The id a script printed. A creating script's marker is an unknown outcome, and so is any other
 * text that is not a Things id: the script ran, and nothing it printed says what it changed. The
 * message never repeats the text, which came from outside the gate.
 */
function returnedId(output: string): string {
  const id = output.trim()
  if (id === THINGS_OUTCOME_UNKNOWN) {
    throw new SessionBridgeOutcomeUnknownError(
      "Things was asked to create the item and the result could not be confirmed"
    )
  }
  if (!THINGS_ID.test(id)) {
    throw new SessionBridgeOutcomeUnknownError(
      "Things returned an id that is not in the Things id format"
    )
  }
  return id
}

/** What `restore-item` prints when the item is no longer as the gate read it. */
export const THINGS_ITEM_CHANGED = "eido:item_changed"

/**
 * Puts back each field that still reads as eido left it, whatever else has changed, and names the
 * rest. The script writes only while the item is as it was just read here.
 */
async function restore(
  runner: ThingsScriptRunner,
  inverse: ThingsRestore,
  idempotencyKey: string
): Promise<UpstreamResult> {
  const now = await readItemState(runner, inverse.id, true)
  if (now === undefined) throw new WriteRefusedError("item_unreadable")
  const { put, kept } = stillEidos(inverse, now)
  if (put === undefined) throw new WriteRefusedError("item_changed", kept)
  const argv = restoreArgv(put)
  const output = await runner("restore-item", argv, {
    // The bridge answers a key it has seen from its journal. An Undo that found the item changed
    // may be asked again, and then says something else.
    idempotencyKey: `${idempotencyKey}:${payloadHash(argv).slice(0, 16)}`,
  })
  if (output.trim() === THINGS_ITEM_CHANGED)
    throw new WriteRefusedError("item_changed", partsOf(inverse))
  const id = returnedId(output)
  return {
    upstreamRef: id,
    result: { id, ...(kept.length === 0 ? {} : { notPutBack: kept }) },
  }
}

function createWriter(kind: ThingsKind): UpstreamWriter {
  return {
    kind,
    connector: THINGS_CONNECTOR,
    channel: "things",
    buildRequest: (intent) => ({
      method: "POST",
      url: thingsDestination(intent.kind) ?? "",
      body: intent,
    }),
    intentFromRequest: (request) => request.body,
    inverse: (_intent, result) => thingsInverse(kind, result),
  }
}

export const THINGS_WRITERS: readonly UpstreamWriter[] =
  THINGS_KINDS.map(createWriter)

export function createThingsTransport(
  runner: ThingsScriptRunner = runThingsScript
): WriteTransport {
  return async (request: WriteRequest): Promise<UpstreamResult> => {
    if (request.connector !== THINGS_CONNECTOR) {
      throw new Error(`unsupported connector "${request.connector}"`)
    }
    const parsed: unknown = JSON.parse(request.body)
    const inverse = validateThingsRestore(parsed)
    if (inverse.ok) {
      return restore(runner, inverse.value, request.idempotencyKey)
    }
    const checked = validateIntent(parsed)
    if (!checked.ok) {
      throw new Error(`invalid intent: ${checked.errors.join("; ")}`)
    }
    const intent = checked.value
    // The bridge runs a keyed write once, so a retry of an unknown outcome cannot repeat it (#911).
    const keyed = { idempotencyKey: request.idempotencyKey }
    // Read before the write: the undo puts this back.
    const before =
      intent.kind === "things.update_todo" ||
      intent.kind === "things.schedule_todo" ||
      intent.kind === "things.complete_todo" ||
      intent.kind === "things.cancel_todo"
        ? await readItemState(runner, intent.args.id, true)
        : undefined
    // It runs unasked, so what the owner wrote there must not be lost with it.
    if (!keepsText(intent, before)) throw new WriteRefusedError(NOT_KEPT_REASON)

    let createdOrUpdatedId: string
    switch (intent.kind) {
      case "things.add_todo": {
        const { title, notes, when, deadline, tags, checklist, project, area } =
          intent.args
        // A Things to-do sits in a project or an area, not both; refuse before anything runs.
        if (project !== undefined && area !== undefined) {
          throw new Error("a to-do goes in a project or an area, not both")
        }
        const evening = when === "evening"
        const viaUrl = evening || (checklist?.length ?? 0) > 0
        if (viaUrl && title === undefined) {
          throw new Error(
            "a title is required to add a to-do with a checklist or for this evening"
          )
        }
        const output = await runner(
          "add-todo",
          [
            title ?? "",
            notes ?? "",
            when ?? "",
            deadline ?? "",
            (tags ?? []).join(","),
            viaUrl
              ? thingsAddUrl("add", { title: title ?? "", evening, checklist })
              : "",
            project ?? "",
            area ?? "",
          ],
          keyed
        )
        createdOrUpdatedId = returnedId(output)
        break
      }
      case "things.update_todo": {
        const { id, title, notes, when, deadline, tags, list, project, area } =
          intent.args
        const keep = "__EIDO_KEEP__"
        const output = await runner(
          "update-todo",
          [
            id,
            title ?? keep,
            notes ?? keep,
            when ?? keep,
            deadline ?? keep,
            tags ? tags.join(",") : keep,
            list ?? keep,
            project ?? keep,
            area ?? keep,
          ],
          keyed
        )
        createdOrUpdatedId = returnedId(output)
        break
      }
      case "things.schedule_todo": {
        const { id, when } = intent.args
        const output = await runner("schedule-todo", [id, when], keyed)
        createdOrUpdatedId = returnedId(output)
        break
      }
      case "things.complete_todo": {
        const { id } = intent.args
        const output = await runner("complete-todo", [id], keyed)
        createdOrUpdatedId = returnedId(output)
        break
      }
      case "things.cancel_todo": {
        const { id } = intent.args
        const output = await runner("cancel-todo", [id], keyed)
        createdOrUpdatedId = returnedId(output)
        break
      }
      case "things.add_project": {
        const { title, notes, when, deadline, tags, area } = intent.args
        const output = await runner(
          "add-project",
          [
            title,
            notes ?? "",
            when ?? "",
            deadline ?? "",
            (tags ?? []).join(","),
            area ?? "",
            when === "evening"
              ? thingsAddUrl("add-project", { title, evening: true })
              : "",
          ],
          keyed
        )
        createdOrUpdatedId = returnedId(output)
        break
      }
      default:
        throw new Error(
          `unsupported things intent kind: ${String(intent.kind)}`
        )
    }

    return {
      upstreamRef: createdOrUpdatedId,
      result: { id: createdOrUpdatedId },
      ...(await gateInverse(runner, intent, createdOrUpdatedId, before)),
    }
  }
}

/** The restore for a write that has run. It reads only, and failing to make one is not an error. */
async function gateInverse(
  runner: ThingsScriptRunner,
  intent: Intent,
  id: string,
  before: ItemState | undefined
): Promise<{ inverse?: ThingsRestore }> {
  const creates =
    intent.kind === "things.add_todo" || intent.kind === "things.add_project"
  if (!creates && before === undefined) return {}
  const inverse = restoreFor(
    intent,
    id,
    before,
    await readItemState(runner, id)
  )
  return inverse === undefined ? {} : { inverse }
}
