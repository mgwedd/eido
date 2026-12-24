import {
  cleanDetails,
  restoreText,
  validateGateCleanDeleteRequest,
  validateGateCleanFindRequest,
  validateGateCleanRestoreRequest,
  validateGateCleanSaveRequest,
} from "@eido/schemas"
import type {
  CoreApiCleanNames,
  GateCleanSaveRequest,
  GateCleanShare,
} from "@eido/schemas"

// The gate's cleaner routes over the same finder and restorer, with the saved texts in memory.

export const NOW = "2026-12-24T15:00:00.000Z"
export const LATER = "2026-12-31T15:00:00.000Z"

type Answer = { status: number; body: unknown }
export type CleanStub = {
  fetch: typeof fetch
  saved: Map<string, GateCleanSaveRequest>
  /** Every request, as `path` and its JSON body. */
  calls: { path: string; body: unknown }[]
  /** Answers a path with this instead, until it is deleted. */
  instead: Map<string, Answer | "unreachable">
  /** What core answers for the names; undefined leaves the request waiting. */
  names: CoreApiCleanNames | undefined
  /** Answers the names requests that are still waiting. */
  answerNames: (names: CoreApiCleanNames) => void
}

export function cleanStub(names?: CoreApiCleanNames): CleanStub {
  const waiting: ((names: CoreApiCleanNames) => void)[] = []
  const stub: CleanStub = {
    answerNames: (found) => {
      for (const reply of waiting.splice(0)) reply(found)
    },
    saved: new Map(),
    calls: [],
    instead: new Map(),
    names,
    fetch: (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      const path = url.replace(/^\/api\/(?:gate|core)/, "")
      const body: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined
      stub.calls.push({ path: url.replace("/api/", ""), body })
      const instead = stub.instead.get(path)
      if (instead === "unreachable")
        return Promise.reject(new TypeError("network"))
      const reply = instead ?? answer(path, body)
      if (reply === undefined)
        return new Promise((resolve, reject) => {
          waiting.push((found) => {
            resolve(Response.json(found))
          })
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"))
          })
        })
      return Promise.resolve(
        Response.json(reply.body, { status: reply.status })
      )
    },
  }
  const shares = (): Answer => ({
    status: 200,
    body: {
      shares: [...stub.saved.values()]
        .reverse()
        .map(({ letters, items }): GateCleanShare => ({
          letters,
          savedAt: NOW,
          expiresAt: LATER,
          count: items.length,
          preview: items.slice(0, 3).map((item) => item.value),
        })),
    },
  })
  const answer = (path: string, body: unknown): Answer | undefined => {
    switch (path) {
      case "/clean/names":
        return stub.names === undefined
          ? undefined
          : { status: 200, body: stub.names }
      case "/clean/saved":
        return shares()
      case "/clean/find": {
        const request = validateGateCleanFindRequest(body)
        if (!request.ok) return { status: 400, body: request }
        const { text, letters, ...options } = request.value
        return {
          status: 200,
          body: {
            letters: letters ?? "WXV",
            details: cleanDetails(text, {
              terms: { health: ["surgery"] },
              ...options,
            }),
          },
        }
      }
      case "/clean/save": {
        const request = validateGateCleanSaveRequest(body)
        if (!request.ok) return { status: 400, body: request }
        stub.saved.set(request.value.letters, request.value)
        return shares()
      }
      case "/clean/delete": {
        const request = validateGateCleanDeleteRequest(body)
        if (!request.ok) return { status: 400, body: request }
        stub.saved.delete(request.value.letters)
        return shares()
      }
      case "/clean/restore": {
        const request = validateGateCleanRestoreRequest(body)
        if (!request.ok) return { status: 400, body: request }
        const { text, picked, also, open } = request.value
        const tables = [
          ...[...stub.saved.values()].filter(
            (one) => one.letters !== open?.letters
          ),
          ...(open === undefined ? [] : [open]),
        ]
        const restored = restoreText(text, tables, ["ZZZ"], {
          picked,
          also,
          open,
        })
        return {
          status: 200,
          body: {
            ...restored,
            found: restored.found.map((one) => ({
              ...one,
              preview: ["Dana Whitlock"],
              ...(one.letters === open?.letters ? {} : { savedAt: NOW }),
            })),
            others: restored.others.map((letters): GateCleanShare => {
              const items = stub.saved.get(letters)?.items ?? []
              return {
                letters,
                savedAt: NOW,
                expiresAt: LATER,
                count: items.length,
                preview: items.map((item) => item.value),
              }
            }),
            gone: restored.gone.map((letters) => ({
              letters,
              savedAt: "2026-12-10T15:00:00.000Z",
              deletedAt: "2026-12-12T15:00:00.000Z",
            })),
          },
        }
      }
      default:
        return { status: 404, body: { code: "not_found", message: "no" } }
    }
  }
  return stub
}
