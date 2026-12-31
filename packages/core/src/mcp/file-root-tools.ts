import type { FileClient } from "@eido/gate"
import type { GateFileRootsRequest } from "@eido/schemas"
import type { ParsedArgs, ToolDefinition } from "./registry"

// Settings tools for file roots (#1192, ADR 0015). The read uses the gate's data-plane route
// `GET /file-roots`, which carries no file content. The prepare tool returns a proposal naming the
// signed `policy.set` ceremony the owner runs on the phone; core never posts a prepare route
// itself. It reads the current list itself, because after its first tool result a turn is offered
// only reads.

/** Reads the owner-signed allowed folders. */
export type FileRootsReader = Pick<FileClient, "roots">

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
