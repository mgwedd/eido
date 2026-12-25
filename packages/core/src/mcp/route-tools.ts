import { payloadHash } from "@eido/gate"
import type { FileClient, InferenceClient } from "@eido/gate"
import type {
  GateFileRootsRequest,
  GateInferenceRoutes,
  InferenceTaskKind,
} from "@eido/schemas"
import type { ParsedArgs, ToolDefinition } from "./registry"

// Settings tools for inference routes and file roots (#1192, ADR 0015). The reads use the gate's
// data-plane routes `GET /inference/routes` and `GET /file-roots`, which carry no key, token or
// file content. The prepare tools return a proposal naming the signed `policy.set` ceremony the
// owner runs on the phone; core never posts a prepare route itself. Each prepare tool reads the
// current list itself, because after its first tool result a turn is offered only reads.

/** Reads the owner-signed inference bucket list. */
export type InferenceRoutesReader = Pick<InferenceClient, "routes">

/** Reads the owner-signed allowed folders. */
export type FileRootsReader = Pick<FileClient, "roots">

/**
 * Every task kind the schema names. A record keyed by the schema's union, so a kind added to the
 * schema without an entry here fails to compile.
 */
const TASK_KIND_SET: Readonly<Record<InferenceTaskKind, true>> = {
  "ask.plan": true,
  "ask.answer": true,
  "ask.settings": true,
  "ask.route": true,
  "ask.chat": true,
  "ask.remember": true,
  "choice.resolve": true,
  "conversation.compact": true,
  "digest.summarize": true,
  "extraction.fields": true,
  "extraction.document_type": true,
  "propose.intents": true,
  "propose.sensitivity": true,
  "reply.prepare": true,
  "voice.turn": true,
  "clean.names": true,
}

const TASK_KINDS: readonly InferenceTaskKind[] =
  Object.keys(TASK_KIND_SET).filter(isTaskKind)

function isTaskKind(value: unknown): value is InferenceTaskKind {
  return typeof value === "string" && Object.hasOwn(TASK_KIND_SET, value)
}

/** The most kinds one bucket takes, as the bucket schema allows. */
const BUCKET_KIND_LIMIT = 8

/** The most allowed folders, as the file roots schema allows. */
const FILE_ROOT_LIMIT = 32

const FILE_ROOT_ID = /^[a-z0-9][a-z0-9-]*$/
const TRASH_DIR = /^[A-Za-z0-9._-]*[A-Za-z0-9_-]$/

/** The trash directory a new folder gets, as the folder editor gives it. */
export const DEFAULT_TRASH_DIR = ".eido-trash"

/** A proposal field holds at most this many characters; a longer path is cut in the middle. */
const FIELD_CHARS = 200

function clip(text: string): string {
  if (text.length <= FIELD_CHARS) return text
  const half = (FIELD_CHARS - 1) / 2
  return `${text.slice(0, Math.ceil(half))}…${text.slice(-Math.floor(half))}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function onlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[]
): boolean {
  return Object.keys(value).every((key) => keys.includes(key))
}

/** `inference_routes_read`: the signed buckets, and the kinds no bucket takes (they run locally). */
export function createInferenceRoutesReadTool(
  gate: InferenceRoutesReader
): ToolDefinition<Record<string, never>> {
  return {
    name: "inference_routes_read",
    kind: "read",
    description:
      "Read which model answers each kind of task: the owner's signed inference buckets (the task kinds each takes, an optional input size limit, the provider and its escalation steps) and the kinds no bucket takes, which run on the local model. Carries no keys. Use the docs tool to explain routing.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    parse: (args) =>
      args === undefined || (isRecord(args) && Object.keys(args).length === 0)
        ? { ok: true, value: {} }
        : { ok: false, reason: "takes no arguments" },
    run: async () => {
      const { buckets } = await gate.routes()
      const routed = new Set(buckets.flatMap((bucket) => bucket.kinds))
      const value = {
        buckets,
        local: TASK_KINDS.filter((kind) => !routed.has(kind)),
      }
      return { type: "text", text: JSON.stringify(value), data: value }
    },
  }
}

/** `file_roots_read`: the allowed folders by id, path and trash name; no file content. */
export function createFileRootsReadTool(
  gate: FileRootsReader
): ToolDefinition<Record<string, never>> {
  return {
    name: "file_roots_read",
    kind: "read",
    description:
      "Read the folders Eido may work in: each allowed folder's id, path and trash folder name. Carries no file names or content. Use the docs tool to explain allowed folders.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    parse: (args) =>
      args === undefined || (isRecord(args) && Object.keys(args).length === 0)
        ? { ok: true, value: {} }
        : { ok: false, reason: "takes no arguments" },
    run: async () => {
      const { roots } = await currentFileRoots(gate)
      return { type: "text", text: JSON.stringify({ roots }), data: { roots } }
    },
  }
}

async function currentFileRoots(
  gate: FileRootsReader
): Promise<GateFileRootsRequest> {
  const signed = await gate.roots()
  return {
    roots: signed.roots.map(({ id, root }) => ({
      id,
      path: root.path,
      trashDir: root.trashDir,
    })),
  }
}

export interface RouteChange {
  kind: InferenceTaskKind
  /** The bucket to take the kind; null runs it on the local model. */
  bucket: string | null
}

function describeRoute(names: readonly string[]): string {
  if (names.length === 0) return "local model"
  return `bucket ${names.join(", ")}`
}

/**
 * The list with `kind` taken only by `bucket` (or by none), in the same order, or the reason it
 * cannot be. A bucket left with no kinds is refused rather than dropped: removing a bucket is an
 * edit the owner makes on the routing page.
 */
export function movedRoutes(
  routes: GateInferenceRoutes,
  change: RouteChange
): { ok: true; routes: GateInferenceRoutes } | { ok: false; reason: string } {
  const names = routes.buckets.map((bucket) => bucket.name)
  if (change.bucket !== null && !names.includes(change.bucket))
    return {
      ok: false,
      reason:
        names.length === 0
          ? `no bucket is named ${change.bucket}; there are no buckets, so every kind runs locally`
          : `no bucket is named ${change.bucket}; the buckets are ${names.join(", ")}`,
    }
  const buckets = []
  for (const bucket of routes.buckets) {
    const target = bucket.name === change.bucket
    const others = bucket.kinds.filter((kind) => kind !== change.kind)
    const kinds = target ? [...others, change.kind] : others
    if (kinds.length === 0)
      return {
        ok: false,
        reason: `bucket ${bucket.name} would take no kinds; remove it on the routing page`,
      }
    if (kinds.length > BUCKET_KIND_LIMIT)
      return {
        ok: false,
        reason: `bucket ${bucket.name} already takes ${String(BUCKET_KIND_LIMIT)} kinds`,
      }
    buckets.push({ ...bucket, kinds })
  }
  return { ok: true, routes: { buckets } }
}

/**
 * `inference_route_prepare`: proposes moving one task kind to a bucket, or back to the local
 * model. The change lands only when the owner signs the `policy.set` ceremony on target
 * `inference-routes` on the phone; the gate refuses a kind that may not leave the Mac.
 */
export function createInferenceRoutePrepareTool(
  gate: InferenceRoutesReader
): ToolDefinition<RouteChange> {
  const parse = (args: unknown): ParsedArgs<RouteChange> => {
    if (
      !isRecord(args) ||
      !onlyKeys(args, ["kind", "bucket"]) ||
      !isTaskKind(args.kind) ||
      !(
        args.bucket === null ||
        (typeof args.bucket === "string" &&
          args.bucket.length > 0 &&
          args.bucket.length <= 64)
      )
    )
      return {
        ok: false,
        reason: `needs kind (one of ${TASK_KINDS.join(", ")}) and bucket (a bucket name, or null for the local model)`,
      }
    return { ok: true, value: { kind: args.kind, bucket: args.bucket } }
  }
  return {
    name: "inference_route_prepare",
    kind: "signed-prepare",
    description:
      "Propose which bucket answers one kind of task, or null to run it on the local model. Nothing changes until the owner signs the change with a passkey on the phone; kinds that may not leave the Mac are refused there. Use inference_routes_read first to see the buckets.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "bucket"],
      properties: {
        kind: { type: "string", enum: [...TASK_KINDS] },
        bucket: { type: ["string", "null"], minLength: 1, maxLength: 64 },
      },
    },
    parse,
    run: async (change) => {
      const routes = await gate.routes()
      const before = routes.buckets
        .filter((bucket) => bucket.kinds.includes(change.kind))
        .map((bucket) => bucket.name)
      const after = change.bucket === null ? [] : [change.bucket]
      if (
        before.length === after.length &&
        before.every((name, index) => name === after[index])
      )
        return {
          type: "text",
          text: `${change.kind} already runs on the ${describeRoute(before)}`,
        }
      const moved = movedRoutes(routes, change)
      if (!moved.ok) return { type: "text", text: moved.reason }
      return {
        type: "proposal",
        summary: `Run ${change.kind} on the ${describeRoute(after)}. Sign on the phone to apply.`,
        proposal: {
          what: `inference route for ${change.kind}`,
          from: describeRoute(before),
          to: describeRoute(after),
          ceremony: {
            purpose: "policy.set",
            target: "inference-routes",
            route: "/inference/routes/prepare",
            payload: moved.routes,
            replaces: payloadHash(routes),
          },
        },
      }
    },
  }
}

export type FileRootChange =
  | { action: "add"; id: string; path: string; trashDir: string }
  | { action: "remove"; id: string }

function parseFileRootChange(args: unknown): ParsedArgs<FileRootChange> {
  const usage: ParsedArgs<FileRootChange> = {
    ok: false,
    reason:
      "needs action (add or remove) and id (lowercase letters, digits and dashes); add also needs path, and takes trashDir",
  }
  if (!isRecord(args) || !onlyKeys(args, ["action", "id", "path", "trashDir"]))
    return usage
  const id = args.id
  if (typeof id !== "string" || id.length > 64 || !FILE_ROOT_ID.test(id))
    return usage
  if (args.action === "remove")
    return args.path === undefined && args.trashDir === undefined
      ? { ok: true, value: { action: "remove", id } }
      : usage
  if (args.action !== "add") return usage
  const path = args.path
  const trashDir = args.trashDir ?? DEFAULT_TRASH_DIR
  if (
    typeof path !== "string" ||
    path.length === 0 ||
    path.length > 4096 ||
    typeof trashDir !== "string" ||
    trashDir.length > 64 ||
    !TRASH_DIR.test(trashDir)
  )
    return usage
  return { ok: true, value: { action: "add", id, path, trashDir } }
}

/**
 * `file_root_prepare`: proposes adding or removing one allowed folder. The owner reviews the
 * folders the host identifies and signs the `policy.set` ceremony on target `file-roots` on the
 * phone; nothing changes before that.
 */
export function createFileRootPrepareTool(
  gate: FileRootsReader
): ToolDefinition<FileRootChange> {
  return {
    name: "file_root_prepare",
    kind: "signed-prepare",
    description:
      "Propose adding a folder Eido may work in, or removing one by its id. The owner reviews the folder the Mac finds and signs with a passkey on the phone; nothing changes before that. Use file_roots_read first to see the folders.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action", "id"],
      properties: {
        action: { type: "string", enum: ["add", "remove"] },
        id: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern: FILE_ROOT_ID.source,
        },
        path: { type: "string", minLength: 1, maxLength: 4096 },
        trashDir: { type: "string", maxLength: 64, pattern: TRASH_DIR.source },
      },
    },
    parse: parseFileRootChange,
    run: async (change) => {
      const current = await currentFileRoots(gate)
      const existing = current.roots.find((root) => root.id === change.id)
      if (change.action === "remove") {
        if (existing === undefined)
          return {
            type: "text",
            text: `no allowed folder has the id ${change.id}`,
          }
        return {
          type: "proposal",
          summary: `Stop allowing ${existing.path}. Review and sign on the phone to apply.`,
          proposal: {
            what: `allowed folder ${change.id}`,
            from: clip(existing.path),
            to: "not allowed",
            ceremony: {
              purpose: "policy.set",
              target: "file-roots",
              route: "/file-roots/prepare",
              payload: {
                roots: current.roots.filter((root) => root.id !== change.id),
              },
            },
          },
        }
      }
      if (existing !== undefined)
        return {
          type: "text",
          text: `the id ${change.id} is already used by ${existing.path}`,
        }
      if (current.roots.length >= FILE_ROOT_LIMIT)
        return {
          type: "text",
          text: `Eido allows at most ${String(FILE_ROOT_LIMIT)} folders`,
        }
      const added = {
        id: change.id,
        path: change.path,
        trashDir: change.trashDir,
      }
      return {
        type: "proposal",
        summary: `Allow ${change.path} as ${change.id}. Review and sign on the phone to apply.`,
        proposal: {
          what: `allowed folder ${change.id}`,
          from: "not allowed",
          to: clip(change.path),
          ceremony: {
            purpose: "policy.set",
            target: "file-roots",
            route: "/file-roots/prepare",
            payload: { roots: [...current.roots, added] },
          },
        },
      }
    },
  }
}
