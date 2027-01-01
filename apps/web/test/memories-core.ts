import type { CoreApiMemory } from "@eido/schemas"
import { memories, memory } from "./fixtures/memories"
import { answerFetch, refusal, type Asked } from "./thing-harness"

export const invalidWords = (message: string): Response =>
  Response.json(
    {
      error: {
        code: "invalid",
        message: "for the log",
        fields: [{ field: "text", message }],
      },
    },
    { status: 422 }
  )

const fieldOf = (body: unknown, name: string): string | undefined => {
  const value: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, name)
      : undefined
  return typeof value === "string" ? value : undefined
}
const textOf = (body: unknown): string => fieldOf(body, "text") ?? ""

/**
 * Core's memories, kept while the test runs. `next` answers the next change instead: a response, a
 * promise of one, or `NETWORK_DOWN`.
 */
export function memoriesCore(
  start: readonly CoreApiMemory[] = memories,
  most = 100
) {
  let nextId = 900
  const core = {
    memories: [...start],
    next: undefined as unknown,
    /** Every answer to a read, instead of the list. */
    read: undefined as unknown,
    asked: [] as Asked[],
    /** What was sent, without the reads. */
    sent: () =>
      core.asked
        .filter(
          ({ method, path }) =>
            method !== "GET" && path.startsWith("/api/core/memories")
        )
        .map(({ method, path, body }) => [
          method,
          path.replace("/api/core/memories", ""),
          ...[fieldOf(body, "text") ?? []].flat(),
        ]),
    reads: () =>
      core.asked.filter(
        ({ method, path }) => method === "GET" && path === "/api/core/memories"
      ).length,
  }
  core.asked = answerFetch(({ method, path, body }) => {
    if (!path.startsWith("/api/core/memories")) return undefined
    if (method === "GET") return core.read ?? { memories: core.memories, most }
    if (core.next !== undefined) {
      const answer = core.next
      core.next = undefined
      return answer
    }
    const [id, undo] = path.slice("/api/core/memories/".length).split("/")
    const text = textOf(body)
    if (method === "POST" && undo === undefined) {
      const known = core.memories.find((one) => one.text === text)
      if (known !== undefined) return known
      if (core.memories.length >= most) return refusal("internal", 409)
      const made = memory((nextId += 1), text, { origin: "list" })
      core.memories = [made, ...core.memories]
      return Response.json(made, { status: 201 })
    }
    const found = core.memories.find((one) => one.id === id)
    if (found === undefined) return refusal("not_found", 404)
    const before = fieldOf(body, "before")
    if (found.text !== (undo === undefined ? fieldOf(body, "was") : text))
      return refusal("invalid_transition", 409)
    if (method === "DELETE" || (undo !== undefined && before === undefined)) {
      core.memories = core.memories.filter((one) => one !== found)
      return new Response(null, { status: 204 })
    }
    const changed = {
      ...found,
      text: before ?? text,
      changedAt: "2026-12-24T15:00:00Z",
    }
    core.memories = core.memories.map((one) => (one === found ? changed : one))
    return undo === undefined ? changed : new Response(null, { status: 204 })
  })
  return core
}

/** Types into a field, found by its label. */
export function fillIn(label: string, value: string): HTMLElement {
  const id = [...document.querySelectorAll("label")].find(
    (one) => one.textContent === label
  )?.htmlFor
  const field = document.getElementById(id ?? "")
  if (!(
    field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
  ))
    throw new Error(`no field ${label}`)
  Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(field) as object,
    "value"
  )?.set?.call(field, value)
  field.dispatchEvent(new Event("input", { bubbles: true }))
  return field
}
