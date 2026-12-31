import { ArgumentError, isRecord, onlyKeys, requiredText } from "./args"
import type { Args } from "./args"
import { requestKeyText, REQUEST_KEY_SCHEMA } from "./request-key"
import type { AssistantContext, GroupCall, ToolResult } from "./types"

// `propose_group` (#1477): several proposals in one call, as after an outage. This file only reads
// the list and writes down the answers. The server makes each call as it makes any other (mcp.ts
// `callEach`), so a group can do nothing that its calls could not do one by one.

export const GROUP_MOST = 10
export const GROUP_BYTES = 64 * 1024
/**
 * How long into a group another call is still begun. The relay gives a whole call 60 s, and a read
 * takes up to 30 s. Only a text can take longer, when core and Messages are both slow: the answer of
 * its group is then lost, and the same group sent again gets it.
 */
export const GROUP_BEGIN_MS = 25_000

export const GROUP_DESCRIPTION =
  "Propose up to 10 changes in one call, such as everything that waited while eido was away. Each names another proposing tool, that tool's own arguments and a request_key of its own. They are taken in order and each stands by itself: one that is refused stops none of the others, and each waits for the owner or runs without asking just as it would alone. The answer has one result for each, in the same order. A group counts as that many calls, and is refused whole when they do not all fit in what is left. When the call fails, times out or its answer is lost, send the very same group again: what was already proposed is not proposed twice."

export const GROUP_INPUT_SCHEMA = {
  type: "object",
  properties: {
    proposals: {
      type: "array",
      minItems: 1,
      maxItems: GROUP_MOST,
      items: {
        type: "object",
        properties: {
          tool: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            description: "The name of a tool that proposes a change",
          },
          arguments: {
            type: "object",
            description: "That tool's arguments, without its request_key",
          },
          request_key: REQUEST_KEY_SCHEMA,
        },
        required: ["tool", "arguments", "request_key"],
        additionalProperties: false,
      },
    },
  },
  required: ["proposals"],
  additionalProperties: false,
}

type Entry = { requestKey: string; call: GroupCall }

function entryOf(value: unknown): Entry {
  if (!isRecord(value))
    throw new ArgumentError(
      "each proposal must be an object with tool, arguments and request_key"
    )
  onlyKeys(value, ["tool", "arguments", "request_key"])
  const tool = requiredText(value, "tool", { min: 1, max: 64 })
  const requestKey = requestKeyText(value)
  const args = value["arguments"]
  if (!isRecord(args)) throw new ArgumentError("arguments must be an object")
  if (Object.hasOwn(args, "request_key"))
    throw new ArgumentError("request_key goes beside arguments, not in them")
  return {
    requestKey,
    call: { tool, args: { ...args, request_key: requestKey } },
  }
}

function entriesOf(args: Args): Entry[] {
  onlyKeys(args, ["proposals"])
  const list = args["proposals"]
  if (!Array.isArray(list) || list.length < 1 || list.length > GROUP_MOST)
    throw new ArgumentError(
      `proposals must be a list of 1 to ${String(GROUP_MOST)}`
    )
  if (Buffer.byteLength(JSON.stringify(list)) > GROUP_BYTES)
    throw new ArgumentError("a group holds at most 64 KiB; send it as two")
  const entries = list.map(entryOf)
  if (new Set(entries.map((entry) => entry.requestKey)).size < entries.length)
    throw new ArgumentError(
      "two proposals have the same request_key; each needs one of its own"
    )
  return entries
}

export async function proposeGroup(
  args: Args,
  context: AssistantContext
): Promise<ToolResult> {
  const entries = entriesOf(args)
  if (context.callEach === undefined)
    return { outcome: "failed", message: "eido cannot take a group here" }
  const results = await context.callEach(entries.map(({ call }) => call))
  return {
    outcome: "ok",
    value: {
      results: entries.map(({ requestKey }, i) =>
        resultOf(requestKey, results[i])
      ),
    },
  }
}

function resultOf(requestKey: string, result: ToolResult | undefined) {
  if (result?.outcome === "ok")
    return { request_key: requestKey, ok: true, ...result.value }
  return {
    request_key: requestKey,
    ok: false,
    message:
      result === undefined || result.outcome === "withheld"
        ? "eido could not answer that call"
        : result.message,
  }
}
