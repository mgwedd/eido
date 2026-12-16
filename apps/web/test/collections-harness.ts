import { vi } from "vitest"
import {
  createdCollection,
  existingCollections,
  startedThread,
  taxesMembers,
  untitledMember,
} from "./fixtures/collections"
import { coreError } from "./fixtures/uploads"

type Call = { method: string; url: string; body: unknown }

/** How each collections route answers. Change a field mid-test to model a retry after a fix. */
type CollectionsMode = {
  list: "ok" | "empty" | "fail" | "malformed" | "pending"
  create: "created" | "taken" | "fail" | "malformed" | "pending"
  members: "ok" | "fail" | "pending"
  thread: "ok" | "fail" | "malformed" | "pending"
  /** PATCH /collections/:id with a new name. */
  rename: "ok" | "taken" | "fail" | "malformed"
  /** PATCH /collections/:id with `archived: true`. */
  archive: "ok" | "fail"
  /** DELETE /collections/:id/members. */
  remove: "ok" | "fail"
  /** GET /documents?collection=. `paged` answers a first page that points at a second. */
  documents:
    | "ok"
    | "empty"
    | "single"
    | "untitled"
    | "paged"
    | "fail"
    | "malformed"
    | "pending"
}

const PENDING = new Promise<Response>(() => {})

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url
}

/**
 * Stubs `fetch` for core's collections and conversations routes and records what was sent.
 * The default mode answers every route with success.
 */
function stubCollectionsCore(initial: Partial<CollectionsMode> = {}) {
  const mode: CollectionsMode = {
    list: "ok",
    create: "created",
    members: "ok",
    thread: "ok",
    rename: "ok",
    archive: "ok",
    remove: "ok",
    documents: "ok",
    ...initial,
  }
  const calls: Call[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input)
      const method = init?.method ?? "GET"
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as unknown)
          : null
      calls.push({ method, url, body })
      const name =
        typeof body === "object" && body !== null && "name" in body
          ? String(body.name)
          : ""

      if (url === "/api/core/collections" && method === "GET") {
        if (mode.list === "pending") return PENDING
        if (mode.list === "fail")
          return Promise.resolve(new Response(null, { status: 500 }))
        if (mode.list === "malformed")
          return Promise.resolve(Response.json({ collections: "none" }))
        return Promise.resolve(
          Response.json({
            collections: mode.list === "empty" ? [] : existingCollections,
          })
        )
      }
      if (url === "/api/core/collections" && method === "POST") {
        if (mode.create === "pending") return PENDING
        if (mode.create === "taken")
          return Promise.resolve(
            Response.json(
              coreError(
                "duplicate_name",
                "A collection with that name exists."
              ),
              { status: 409 }
            )
          )
        if (mode.create === "fail")
          return Promise.resolve(new Response(null, { status: 500 }))
        if (mode.create === "malformed")
          return Promise.resolve(Response.json({ id: 7 }, { status: 201 }))
        return Promise.resolve(
          Response.json(createdCollection(name), { status: 201 })
        )
      }
      if (url.startsWith("/api/core/collections/") && method === "PUT") {
        if (mode.members === "pending") return PENDING
        if (mode.members === "fail")
          return Promise.resolve(new Response(null, { status: 500 }))
        return Promise.resolve(Response.json(existingCollections[0]))
      }
      if (url.startsWith("/api/core/collections/") && method === "PATCH") {
        const id = url.slice("/api/core/collections/".length)
        const found = existingCollections.find((c) => c.id === id)
        if (found === undefined)
          return Promise.resolve(new Response(null, { status: 404 }))
        if (typeof body === "object" && body !== null && "archived" in body) {
          if (mode.archive === "fail")
            return Promise.resolve(new Response(null, { status: 500 }))
          return Promise.resolve(Response.json({ ...found }))
        }
        if (mode.rename === "taken")
          return Promise.resolve(
            Response.json(
              coreError(
                "duplicate_name",
                "A collection with that name exists."
              ),
              { status: 409 }
            )
          )
        if (mode.rename === "fail")
          return Promise.resolve(new Response(null, { status: 500 }))
        if (mode.rename === "malformed")
          return Promise.resolve(Response.json({ id: 7 }))
        return Promise.resolve(Response.json({ ...found, name }))
      }
      if (url.startsWith("/api/core/collections/") && method === "DELETE") {
        if (mode.remove === "fail")
          return Promise.resolve(new Response(null, { status: 500 }))
        const id = url.slice(
          "/api/core/collections/".length,
          url.length - "/members".length
        )
        const found = existingCollections.find((c) => c.id === id)
        return Promise.resolve(
          found === undefined
            ? new Response(null, { status: 404 })
            : Response.json({
                ...found,
                documentCount: found.documentCount - 1,
              })
        )
      }
      if (url.startsWith("/api/core/documents?") && method === "GET") {
        if (mode.documents === "pending") return PENDING
        if (mode.documents === "fail")
          return Promise.resolve(new Response(null, { status: 500 }))
        if (mode.documents === "malformed")
          return Promise.resolve(Response.json({ documents: "none" }))
        if (mode.documents === "empty")
          return Promise.resolve(
            Response.json({ documents: [], nextOffset: null })
          )
        if (mode.documents === "single")
          return Promise.resolve(
            Response.json({
              documents: taxesMembers.slice(0, 1),
              nextOffset: null,
            })
          )
        if (mode.documents === "untitled")
          return Promise.resolve(
            Response.json({ documents: [untitledMember], nextOffset: null })
          )
        if (mode.documents === "paged") {
          const offset = new URL(
            url,
            "http://example.invalid"
          ).searchParams.get("offset")
          return Promise.resolve(
            offset === "0"
              ? Response.json({
                  documents: taxesMembers.slice(0, 2),
                  nextOffset: 2,
                })
              : Response.json({
                  documents: taxesMembers.slice(2),
                  nextOffset: null,
                })
          )
        }
        return Promise.resolve(
          Response.json({ documents: taxesMembers, nextOffset: null })
        )
      }
      if (url === "/api/core/conversations" && method === "POST") {
        if (mode.thread === "pending") return PENDING
        if (mode.thread === "fail")
          return Promise.resolve(new Response(null, { status: 500 }))
        if (mode.thread === "malformed")
          return Promise.resolve(Response.json({ id: 7 }, { status: 201 }))
        const sent = typeof body === "object" && body !== null ? body : {}
        const collectionId =
          "collectionId" in sent ? String(sent.collectionId) : ""
        const title = "title" in sent ? String(sent.title) : ""
        return Promise.resolve(
          Response.json(startedThread(collectionId, title), { status: 201 })
        )
      }
      return Promise.resolve(new Response(null, { status: 204 }))
    })
  )
  return { mode, calls }
}

export { stubCollectionsCore }
export type { Call, CollectionsMode }
