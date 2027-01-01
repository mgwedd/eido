import { request as httpRequest } from "node:http"
import { afterEach, describe, expect, test } from "vitest"
import { fixture } from "../brief/brief.test-support"
import { insertBrief } from "../brief/store"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import {
  basePath,
  hostHeader,
  listenCoreApi,
  loopbackHost,
  requestBodyLimit,
  withListenHost,
} from "./listen"
import type { CoreApi } from "./listen"
import { OWNER_COOKIE, RUNNING, ownerFetch } from "./session.test-support"

const open: CoreApi[] = []

afterEach(async () => {
  await Promise.all(open.splice(0).map((api) => api.close()))
})

async function listen(
  overrides: Partial<Parameters<typeof listenCoreApi>[0]> = {}
): Promise<CoreApi> {
  const api = await listenCoreApi({
    profile: createProfileStore(openIndex(":memory:"), {
      audit: () => Promise.resolve(),
    }),
    host: "127.0.0.1",
    port: 0,
    basePath: "",
    allowedHosts: [],
    sessions: RUNNING,
    ...overrides,
  })
  open.push(api)
  return api
}

/** GET `path` on the listener with the given Host header; resolves the status. */
function get(api: CoreApi, path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: api.host,
        port: api.port,
        path,
        headers: { host, cookie: OWNER_COOKIE },
      },
      (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      }
    )
    req.on("error", reject)
    req.end()
  })
}

describe("listenCoreApi routes for the edit form's pickers (#991)", () => {
  test("serves /apple/targets and /files/folders only with their deps", async () => {
    const host = (api: CoreApi) => `127.0.0.1:${String(api.port)}`
    const bare = await listen()
    expect(await get(bare, "/apple/targets", host(bare))).toBe(404)
    expect(await get(bare, "/files/folders?root=docs", host(bare))).toBe(404)
    const wired = await listen({
      appleTargets: {
        client: {
          listCalendars: () => Promise.resolve({ calendars: [] }),
          listReminderLists: () => Promise.resolve({ calendars: [] }),
        },
      },
      fileFolders: {
        folders: () => Promise.resolve({ folders: [], truncated: false }),
      },
    })
    expect(await get(wired, "/apple/targets", host(wired))).toBe(200)
    expect(await get(wired, "/files/folders?root=docs", host(wired))).toBe(200)
  })
})

describe("listenCoreApi SimpleFIN routes (#1015)", () => {
  const ACCOUNT = "acc_a"

  /** Sends `method path` to the listener; resolves the status and the JSON body. */
  function send(
    api: CoreApi,
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; body: unknown }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: api.host,
          port: api.port,
          path,
          method,
          headers: {
            host: `127.0.0.1:${String(api.port)}`,
            "content-type": "application/json",
            cookie: OWNER_COOKIE,
          },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on("data", (chunk: Buffer) => chunks.push(chunk))
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            })
          })
        }
      )
      req.on("error", reject)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
  }

  test("serves the sync, accounts and assignments routes only with their deps", async () => {
    const db = openIndex(":memory:")
    db.exec(`
      INSERT INTO entities (id, kind, name, tag, created_at) VALUES
        ('00000000-0000-4000-8000-000000000001', 'personal', 'Home', 'HOME', '2026-01-01T00:00:00Z');
      INSERT INTO accounts (id, connector, name, currency, entity_id, balance_cents, balance_at) VALUES
        ('${ACCOUNT}', 'simplefin', 'Everyday', 'USD', NULL, 5000, NULL);`)
    const assignment = {
      accountId: ACCOUNT,
      entityId: "00000000-0000-4000-8000-000000000001",
    }

    const bare = await listen()
    expect(
      (await send(bare, "POST", "/connectors/simplefin/sync")).status
    ).toBe(404)
    expect(
      (await send(bare, "GET", "/connectors/simplefin/accounts")).status
    ).toBe(404)
    expect(
      (await send(bare, "PUT", "/connectors/simplefin/assignments", assignment))
        .status
    ).toBe(404)

    const wired = await listen({
      syncSimpleFin: () =>
        Promise.resolve({
          status: "synced",
          nextSyncAt: "2026-02-21T00:00:00.000Z",
        }),
      simplefinAccounts: { db, backfill: () => Promise.resolve() },
    })
    expect(await send(wired, "POST", "/connectors/simplefin/sync")).toEqual({
      status: 200,
      body: { status: "synced", nextSyncAt: "2026-02-21T00:00:00.000Z" },
    })
    const accounts = await send(wired, "GET", "/connectors/simplefin/accounts")
    expect(accounts.status).toBe(200)
    expect(accounts.body).toMatchObject({
      accounts: [{ id: ACCOUNT, name: "Everyday" }],
    })
    const assigned = await send(
      wired,
      "PUT",
      "/connectors/simplefin/assignments",
      assignment
    )
    expect(assigned.status).toBe(200)
    expect(assigned.body).toMatchObject({ id: ACCOUNT })
  })
})

describe("loopbackHost", () => {
  test.each(["127.0.0.1", "::1"])("accepts %s", (host) => {
    expect(loopbackHost(host)).toBe(host)
  })

  test.each([
    "0.0.0.0",
    "::",
    "192.168.1.20",
    "100.64.0.1",
    "127.0.0.2",
    "localhost",
    "",
  ])("refuses %j", (host) => {
    expect(() => loopbackHost(host)).toThrow(
      "core's API binds to 127.0.0.1 or ::1 only"
    )
  })
})

describe("basePath", () => {
  test.each(["", "/api/core", "/core", "/.well", "/api/..core"])(
    "accepts %j",
    (path) => {
      expect(basePath(path)).toBe(path)
    }
  )

  test.each([
    "/",
    "api/core",
    "/api/core/",
    "/api//core",
    "/api core",
    "/.",
    "/..",
    "/api/../core",
    "/api/.",
  ])("refuses %j", (path) => {
    expect(() => basePath(path)).toThrow("the base path must look like")
  })
})

describe("requestBodyLimit", () => {
  test.each([
    ["POST", "/api/core/uploads", "/api/core"],
    ["POST", "/api/core/uploads/", "/api/core"],
    ["POST", "/uploads", ""],
  ])("gives %s %s 25 MiB", (method, path, base) => {
    expect(requestBodyLimit(method, path, base)).toBe(25 * 1024 * 1024)
  })

  test.each(["/api/core/access/try", "/api/core/routines/try"])(
    "gives a try at %s 1 MiB, and only that request",
    (path) => {
      expect(requestBodyLimit("POST", path, "/api/core")).toBe(1024 * 1024)
      expect(requestBodyLimit("GET", path, "/api/core")).toBe(64 * 1024)
    }
  )

  test.each([
    ["PUT", "/api/core/uploads", "/api/core"],
    ["POST", "/uploads", "/api/core"],
    ["POST", "/api/core/uploads/x", "/api/core"],
    ["POST", "/api/core/profile", "/api/core"],
  ])("keeps %s %s at 64 KiB", (method, path, base) => {
    expect(requestBodyLimit(method, path, base)).toBe(64 * 1024)
  })
})

describe("hostHeader", () => {
  test("brackets the IPv6 loopback", () => {
    expect(hostHeader("::1", 8789)).toBe("[::1]:8789")
    expect(hostHeader("127.0.0.1", 8789)).toBe("127.0.0.1:8789")
  })
})

describe("listenCoreApi", () => {
  test("answers the listen address and the configured hosts, and 421 for any other", async () => {
    const api = await listen({
      allowedHosts: ["eido.example.invalid", "127.0.0.1:1"],
    })
    expect(api.port).toBeGreaterThan(0)
    expect(api.allowedHosts).toEqual([
      `127.0.0.1:${String(api.port)}`,
      "eido.example.invalid",
      "127.0.0.1:1",
    ])
    expect(await get(api, "/profile", `127.0.0.1:${String(api.port)}`)).toBe(
      200
    )
    expect(await get(api, "/profile", "eido.example.invalid")).toBe(200)
    expect(await get(api, "/profile", "rebound.example.invalid")).toBe(421)
    expect(await get(api, "/profile", "localhost")).toBe(421)
  })

  test("listens on the IPv6 loopback", async () => {
    const api = await listen({ host: "::1" })
    expect(await get(api, "/profile", `[::1]:${String(api.port)}`)).toBe(200)
  })

  test("serves under the base path only", async () => {
    const api = await listen({ basePath: "/api/core" })
    const host = `127.0.0.1:${String(api.port)}`
    expect(await get(api, "/api/core/profile", host)).toBe(200)
    expect(await get(api, "/profile", host)).toBe(404)
  })

  test("rejects when the port is taken", async () => {
    const first = await listen()
    await expect(listen({ port: first.port })).rejects.toMatchObject({
      code: "EADDRINUSE",
    })
  })

  test("close stops taking connections", async () => {
    const api = await listen()
    await api.close()
    open.splice(open.indexOf(api), 1)
    await expect(
      get(api, "/profile", `127.0.0.1:${String(api.port)}`)
    ).rejects.toMatchObject({ code: "ECONNREFUSED" })
  })
})

test("withListenHost does not list the listen address twice", () => {
  expect(
    withListenHost("127.0.0.1:8789", ["127.0.0.1:8789", "eido.example.invalid"])
  ).toEqual(["127.0.0.1:8789", "eido.example.invalid"])
})

describe("listenCoreApi morning brief (#40)", () => {
  test("hands the gate's pending count to the latest brief", async () => {
    const f = await fixture()
    insertBrief(f.db, {
      id: "brief-2026-11-02",
      forDate: "2026-11-02",
      generatedAt: "2026-11-02T06:02:00.000Z",
      windowStart: "2026-11-01T06:00:00.000Z",
      windowEnd: "2026-11-02T06:00:00.000Z",
      lines: [],
      coverage: {
        messagesRead: 0,
        messagesTotal: 0,
        documentsRead: 0,
        documentsTotal: 0,
        windowStart: "2026-11-01T06:00:00.000Z",
        windowEnd: "2026-11-02T06:00:00.000Z",
        skipped: 0,
      },
      coverageLine: "",
    })
    const api = await listen({
      profile: f.profile,
      documents: { db: f.db },
      pendingApprovals: () => Promise.resolve(4),
    })
    const response = await ownerFetch(
      `http://127.0.0.1:${String(api.port)}/brief/latest`
    )
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    expect(body).toMatchObject({ pendingApprovals: 4 })
  })
})
