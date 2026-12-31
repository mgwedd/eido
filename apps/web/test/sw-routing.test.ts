import { readFileSync } from "node:fs"
import path from "node:path"
import { runInNewContext } from "node:vm"
import { TRACE_HEADER, isTraceId } from "@eido/schemas"
import { describe, expect, test } from "vitest"
import { REFRESH_MESSAGE } from "../hooks/use-refresh-on-return"
import { QUEUE_TAG } from "../lib/queue/app-badge"
import { openedThing, thingHref } from "../lib/things"

type Kind = "static" | "navigation" | "api-read" | "network-only"
type Request = {
  method: string
  url: string
  origin: string
  mode?: string
  hasAuthorization?: boolean
}
type Receipt = { probe: string; receivedAt: number }
type UploadBody = { deviceNow: number; receipts: Receipt[] }
type ReceiptStore = {
  put: (entry: Receipt) => Promise<unknown>
  all: () => Promise<Receipt[]>
  remove: (ids: string[]) => Promise<unknown>
}
type Response = { status: number; type: string; cacheControl?: string | null }

const source = readFileSync(
  path.join(__dirname, "..", "public", "sw-routing.js"),
  "utf8"
)
const exported: unknown = runInNewContext(
  `${source}\n({ classifyRequest, isCacheableResponse, notificationForPush, recordProbeReceipt, uploadProbeReceipts, newTraceId, TRACE_HEADER, QUEUE_TAG, ALERT_URLS, alertTarget, pageCacheKey })`,
  { URL, crypto }
)
const {
  classifyRequest,
  isCacheableResponse,
  notificationForPush,
  recordProbeReceipt,
  uploadProbeReceipts,
  newTraceId,
  TRACE_HEADER: SW_TRACE_HEADER,
  QUEUE_TAG: SW_QUEUE_TAG,
  ALERT_URLS,
  alertTarget,
  pageCacheKey,
} = exported as {
  classifyRequest: (request: Request) => Kind
  isCacheableResponse: (response: Response) => boolean
  notificationForPush: (payload: string) => {
    title: string
    body: string | undefined
    url: string
    tag: string
    badge?: number
  } | null
  recordProbeReceipt: (
    store: ReceiptStore,
    payload: string,
    now: () => number
  ) => Promise<boolean>
  uploadProbeReceipts: (
    store: ReceiptStore,
    post: (body: UploadBody) => Promise<boolean>,
    now: () => number
  ) => Promise<number>
  newTraceId: () => string
  TRACE_HEADER: string
  QUEUE_TAG: string
  ALERT_URLS: readonly string[]
  alertTarget: (url: unknown) => string
  pageCacheKey: (url: string) => string
}

describe("trace id (issue 1194)", () => {
  test("uses the header core and the gate read", () => {
    expect(SW_TRACE_HEADER).toBe(TRACE_HEADER)
  })

  test("makes a well-formed id, a new one each call", () => {
    const first = newTraceId()
    expect(isTraceId(first)).toBe(true)
    expect(newTraceId()).not.toBe(first)
  })
})

const ORIGIN = "https://eido.example.ts.net"
function classify(pathname: string, init: Partial<Request> = {}): Kind {
  return classifyRequest({
    method: "GET",
    url: `${ORIGIN}${pathname}`,
    origin: ORIGIN,
    ...init,
  })
}

describe("classifyRequest", () => {
  test("build assets and icons are static", () => {
    expect(classify("/_next/static/chunks/app.js")).toBe("static")
    expect(classify("/manifest.webmanifest")).toBe("static")
    expect(classify("/icon/192")).toBe("static")
    expect(classify("/apple-icon")).toBe("static")
  })

  test("page loads are navigations", () => {
    expect(classify("/", { mode: "navigate" })).toBe("navigation")
    expect(classify("/", { mode: "navigate" })).toBe("navigation")
  })

  test("read API GETs are cacheable", () => {
    expect(classify("/api/intents")).toBe("api-read")
  })

  test("nonce, approval and signing requests never use the cache", () => {
    for (const p of [
      "/api/nonce",
      "/api/approvals/123",
      "/api/intents/123/approve",
      "/api/gate/intents/123/tap",
      "/api/sign",
      "/api/passkeys/options",
      "/api/webauthn/challenge",
      "/api/gate/access",
      "/api/gate/assistant/listening",
      "/api/core/password-notice",
      "/api/core/memories",
      "/api/core/password-notice/tidy",
    ]) {
      expect(classify(p), p).toBe("network-only")
    }
    expect(classify("/unlock", { mode: "navigate" })).toBe("network-only")
    expect(classify("/enroll", { mode: "navigate" })).toBe("network-only")
    expect(classify("/api/gate/passkey/enroll", { method: "GET" })).toBe(
      "network-only"
    )
    expect(classify("/api/gate/file-roots")).toBe("network-only")
    expect(classify("/api/gate/admin/stack")).toBe("network-only")
    expect(
      classify("/api/gate/connect/google/callback?state=s&code=c", {
        mode: "navigate",
      })
    ).toBe("network-only")
    expect(classify("/admin", { mode: "navigate" })).toBe("network-only")
  })

  test("writes, cross-origin, probes and the worker itself bypass the cache", () => {
    expect(classify("/api/intents", { method: "POST" })).toBe("network-only")
    expect(
      classify("/api/intents", { url: "https://other.example/api/intents" })
    ).toBe("network-only")
    expect(classify("/healthz")).toBe("network-only")
    expect(classify("/sw.js")).toBe("network-only")
    expect(classify("/api/intents", { hasAuthorization: true })).toBe(
      "network-only"
    )
  })

  test("unknown same-origin requests are network-only", () => {
    expect(classify("/something-else")).toBe("network-only")
  })
})

describe("isCacheableResponse", () => {
  test("stores complete same-origin 200 responses", () => {
    expect(isCacheableResponse({ status: 200, type: "basic" })).toBe(true)
    expect(
      isCacheableResponse({
        status: 200,
        type: "basic",
        cacheControl: "public, max-age=60",
      })
    ).toBe(true)
  })

  test("never stores no-store responses", () => {
    for (const cacheControl of [
      "no-store",
      "private, no-cache, no-store, max-age=0, must-revalidate",
      "NO-STORE",
    ]) {
      expect(
        isCacheableResponse({ status: 200, type: "basic", cacheControl })
      ).toBe(false)
    }
  })

  test("never stores errors, partial or opaque responses", () => {
    expect(isCacheableResponse({ status: 500, type: "basic" })).toBe(false)
    expect(isCacheableResponse({ status: 206, type: "basic" })).toBe(false)
    expect(isCacheableResponse({ status: 200, type: "opaque" })).toBe(false)
  })
})

describe("push notification routing", () => {
  test("shows only fixed generic copy and the pending count", () => {
    expect(notificationForPush('{"v":1,"pending":2}')).toEqual({
      title: "Waiting for you",
      body: "2 approvals",
      url: "/?open=waiting",
      tag: "eido-queue",
      badge: 2,
    })
    expect(notificationForPush('{"v":1,"pending":1}')).toEqual({
      title: "Waiting for you",
      body: "1 approval",
      url: "/?open=waiting",
      tag: "eido-queue",
      badge: 1,
    })
    // The app closes the queue's alerts by the tag the worker gave them.
    expect(QUEUE_TAG).toBe(SW_QUEUE_TAG)
  })

  test("rejects malformed and non-exact payloads", () => {
    expect(notificationForPush("not json")).toBeNull()
    expect(
      notificationForPush('{"v":1,"pending":2,"intent":"private"}')
    ).toBeNull()
    expect(notificationForPush('{"v":2,"pending":2}')).toBeNull()
    expect(notificationForPush('{"v":1,"pending":-1}')).toBeNull()
  })

  test("shows the recovery alert with a fixed title, no body and the sign-in page", () => {
    expect(notificationForPush('{"v":1,"recovery":"started"}')).toEqual({
      title: "eido recovery started",
      body: undefined,
      url: "/unlock",
      tag: "eido-recovery",
    })
  })

  test("refuses recovery payloads that are not exactly the started shape", () => {
    expect(notificationForPush('{"v":1,"recovery":"finished"}')).toBeNull()
    expect(notificationForPush('{"v":1,"recovery":true}')).toBeNull()
    expect(notificationForPush('{"v":2,"recovery":"started"}')).toBeNull()
    expect(notificationForPush('{"recovery":"started"}')).toBeNull()
    expect(
      notificationForPush('{"v":1,"recovery":"started","id":"abc"}')
    ).toBeNull()
    expect(
      notificationForPush('{"v":1,"recovery":"started","pending":1}')
    ).toBeNull()
    expect(notificationForPush('["recovery","started"]')).toBeNull()
    expect(notificationForPush("null")).toBeNull()
  })

  test.each([
    [
      "refused",
      "A change was stopped before anything was sent. Tap to see why.",
    ],
    ["failed", "A change did not go through. Tap to see why."],
    ["unknown", "Not sure a change went through. Tap to say whether it did."],
  ])(
    "shows the %s execution alert with its own copy and what eido did",
    (outcome, body) => {
      expect(notificationForPush(`{"v":1,"execution":"${outcome}"}`)).toEqual({
        title: "eido",
        body,
        url: "/?open=done",
        tag: "eido-execution",
      })
    }
  )

  test("refuses execution payloads that are not exactly a known outcome", () => {
    expect(notificationForPush('{"v":1,"execution":"executed"}')).toBeNull()
    expect(notificationForPush('{"v":1,"execution":"toString"}')).toBeNull()
    expect(notificationForPush('{"v":1,"execution":"__proto__"}')).toBeNull()
    expect(notificationForPush('{"v":1,"execution":true}')).toBeNull()
    expect(notificationForPush('{"v":2,"execution":"failed"}')).toBeNull()
    expect(notificationForPush('{"execution":"failed"}')).toBeNull()
    expect(
      notificationForPush('{"v":1,"execution":"failed","intent":"abc"}')
    ).toBeNull()
    expect(
      notificationForPush('{"v":1,"execution":"failed","recovery":"started"}')
    ).toBeNull()
  })

  test("shows the stopped connector alert, without saying which, and the connections", () => {
    expect(notificationForPush('{"v":1,"connector":"stopped"}')).toEqual({
      title: "eido",
      body: "A connection stopped. Tap to fix it.",
      url: "/?open=connections",
      tag: "eido-connector",
    })
    for (const payload of [
      '{"v":1,"connector":"gmail"}',
      '{"v":2,"connector":"stopped"}',
      '{"v":1,"connector":"stopped","name":"gmail"}',
    ])
      expect(notificationForPush(payload), payload).toBeNull()
  })

  test("shows a routine's alert, without saying which, and the routines", () => {
    expect(notificationForPush('{"v":1,"routine":"result"}')).toEqual({
      title: "eido",
      body: "A routine has something to show you.",
      url: "/?open=routines",
      tag: "eido-routine-result",
    })
    expect(notificationForPush('{"v":1,"routine":"not_run"}')).toEqual({
      title: "eido",
      body: "A routine could not do a step. Tap to see why.",
      url: "/?open=routines",
      tag: "eido-routine-not-run",
    })
    for (const payload of [
      '{"v":1,"routine":"done"}',
      '{"v":1,"routine":"toString"}',
      '{"v":1,"routine":["result"]}',
      '{"v":2,"routine":"result"}',
      '{"routine":"result"}',
      '{"v":1,"routine":"result","name":"Note to the landlord"}',
    ])
      expect(notificationForPush(payload), payload).toBeNull()
  })

  test("shows who made many changes, how many and where, and opens their run", () => {
    const run = "3f2a9c1e-7b4d-4e8a-9f06-1c2d3e4f5a6b"
    const alert = (over: object) =>
      notificationForPush(
        JSON.stringify({ v: 1, changes: 100, party: "claude", run, ...over })
      )
    expect(alert({ area: "todos" })).toEqual({
      title: "eido",
      body: "Claude changed 100 to-dos in the last 10 minutes.",
      url: thingHref("done", { run }),
      tag: "eido-changes",
    })
    expect(alert({ party: "eido" })?.body).toBe(
      "eido made 100 changes in the last 10 minutes."
    )
    for (const over of [
      { v: 2 },
      { changes: "100" },
      { changes: 0 },
      { party: "toString" },
      { party: "Ana" },
      { area: "__proto__" },
      { run: "a/../queue" },
      { run: undefined },
      { titles: ["Pay Ana"] },
    ])
      expect(alert(over), JSON.stringify(over)).toBeNull()
  })

  test("only the addresses of alerts open, and each opens a card of the app or the sign-in page", () => {
    const run = thingHref("done", { run: "run-1" })
    expect(openedThing(run.slice(1))?.params).toEqual({ run: "run-1" })
    expect([...ALERT_URLS]).toEqual([
      thingHref("waiting"),
      thingHref("done"),
      thingHref("connections"),
      thingHref("routines"),
      "/unlock",
    ])
    for (const url of [...ALERT_URLS, run]) expect(alertTarget(url)).toBe(url)
    for (const url of [
      "https://elsewhere.invalid/",
      "//elsewhere.invalid",
      "/?open=dev",
      `${run}&next=/x`,
      `${run}/../x`,
      "/?open=dev&run=run-1",
      "/activity",
      "toString",
      ["/unlock"],
      null,
      undefined,
    ])
      expect(alertTarget(url), String(url)).toBe("/?open=waiting")
  })

  test("the chat is kept once, whatever its address asks for", () => {
    expect(pageCacheKey(`${ORIGIN}/?open=document&id=abc`)).toBe("/")
    expect(pageCacheKey(`${ORIGIN}/`)).toBe("/")
    expect(pageCacheKey(`${ORIGIN}/unlock`)).toBe(`${ORIGIN}/unlock`)
  })

  describe("a page asked for", () => {
    const workerSource = readFileSync(
      path.join(__dirname, "..", "public", "sw.js"),
      "utf8"
    )

    type WebResponse = Awaited<ReturnType<typeof fetch>>

    /** Loads a page with this answer from the network, and this kept page. */
    async function load(answer: WebResponse, kept?: WebResponse) {
      const listeners = new Map<string, (event: unknown) => void>()
      const stored: string[] = []
      runInNewContext(`${source}\n${workerSource}`, {
        self: {
          location: { origin: ORIGIN },
          addEventListener: (
            name: string,
            listener: (event: unknown) => void
          ) => {
            listeners.set(name, listener)
          },
        },
        URL,
        Response,
        indexedDB: {
          open: () => {
            throw new Error("no receipts here")
          },
        },
        fetch: () => Promise.resolve(answer),
        caches: {
          match: (key: string) =>
            Promise.resolve(key === "/" ? kept : undefined),
          open: () =>
            Promise.resolve({ put: (key: string) => stored.push(key) }),
        },
        importScripts: () => undefined,
      })
      let replied: Promise<WebResponse> | undefined
      const waits: Promise<unknown>[] = []
      listeners.get("fetch")?.({
        request: {
          method: "GET",
          url: `${ORIGIN}/?open=update`,
          mode: "navigate",
          headers: new Headers(),
        },
        respondWith: (reply: Promise<WebResponse>) => {
          replied = reply
        },
        waitUntil: (wait: Promise<unknown>) => waits.push(wait),
      })
      const reply = await replied
      await Promise.all(waits)
      return { text: await reply?.text(), stored }
    }

    test.each([502, 503, 504])(
      "while eido restarts, answered %s, is the kept one",
      async (status) => {
        const away = () => new Response("Bad Gateway", { status })
        expect((await load(away(), new Response("the chat"))).text).toBe(
          "the chat"
        )
        // Nothing is kept yet: the answer itself, not an error of the browser's.
        expect((await load(away())).text).toBe("Bad Gateway")
      }
    )

    test("and answered otherwise is that answer", async () => {
      const missing = new Response("Not here", { status: 404 })
      expect((await load(missing, new Response("the chat"))).text).toBe(
        "Not here"
      )
    })
  })

  describe("a tapped alert", () => {
    const workerSource = readFileSync(
      path.join(__dirname, "..", "public", "sw.js"),
      "utf8"
    )

    /** Taps an alert with these windows open: what was opened, and what the windows were told. */
    async function tap(data: unknown, windows: string[]) {
      const listeners = new Map<string, (event: unknown) => void>()
      const opened: string[] = []
      const told: unknown[] = []
      const worker = {
        location: { origin: ORIGIN },
        clients: {
          matchAll: () =>
            Promise.resolve(
              windows.map((url) => ({
                url,
                focus: () => {
                  told.push("focus")
                  return Promise.resolve()
                },
                postMessage: (message: unknown) => told.push(message),
              }))
            ),
          openWindow: (url: string) => {
            opened.push(url)
            return Promise.resolve()
          },
        },
        addEventListener: (
          name: string,
          listener: (event: unknown) => void
        ) => {
          listeners.set(name, listener)
        },
      }
      runInNewContext(`${source}\n${workerSource}`, {
        self: worker,
        URL,
        importScripts: () => undefined,
      })
      let waited: Promise<unknown> | undefined
      listeners.get("notificationclick")?.({
        notification: { close: () => undefined, data },
        waitUntil: (promise: Promise<unknown>) => {
          waited = promise
        },
      })
      await waited
      return { opened, told }
    }

    test.each([
      "?open=waiting",
      "?open=done",
      "?open=done&run=run-1",
      "?open=connections",
      "?open=routines",
    ])(
      "opens %s in a new window, or in the chat already open",
      async (search) => {
        const url = `/${search}`
        expect(await tap({ url }, [])).toEqual({
          opened: [`${ORIGIN}${url}`],
          told: [],
        })
        expect(await tap({ url }, [`${ORIGIN}/unlock`])).toEqual({
          opened: [`${ORIGIN}${url}`],
          told: [],
        })
        expect(await tap({ url }, [`${ORIGIN}/`])).toEqual({
          opened: [],
          told: [{ type: "eido:open", search }, REFRESH_MESSAGE, "focus"],
        })
      }
    )

    test("for recovery opens the sign-in page, and tells one already open no card", async () => {
      expect(await tap({ url: "/unlock" }, [`${ORIGIN}/`])).toEqual({
        opened: [`${ORIGIN}/unlock`],
        told: [],
      })
      expect(await tap({ url: "/unlock" }, [`${ORIGIN}/unlock`])).toEqual({
        opened: [],
        told: [REFRESH_MESSAGE, "focus"],
      })
    })

    test.each([{ url: "https://elsewhere.invalid/" }, { url: 7 }, null])(
      "with %j opens what waits",
      async (data) => {
        expect((await tap(data, [])).opened).toEqual([
          `${ORIGIN}/?open=waiting`,
        ])
      }
    )
  })

  test("a page load is kept under its key, and offline the chat stands in for it", async () => {
    const workerSource = readFileSync(
      path.join(__dirname, "..", "public", "sw.js"),
      "utf8"
    )
    const kept = new Map<unknown, unknown>()
    let listener: ((event: unknown) => void) | undefined
    let online = true
    const page = {
      status: 200,
      type: "basic",
      headers: { get: () => "private, no-cache, must-revalidate" },
      clone: () => "the chat",
    }
    runInNewContext(`${source}\n${workerSource}`, {
      self: {
        location: { origin: ORIGIN },
        addEventListener: (name: string, added: (event: unknown) => void) => {
          if (name === "fetch") listener = added
        },
      },
      URL,
      importScripts: () => undefined,
      indexedDB: fakeIndexedDb().indexedDB,
      setTimeout,
      caches: {
        open: () =>
          Promise.resolve({
            put: (key: unknown, copy: unknown) => {
              kept.set(key, copy)
              return Promise.resolve()
            },
          }),
        match: (key: unknown) => Promise.resolve(kept.get(key)),
      },
      fetch: () =>
        online ? Promise.resolve(page) : Promise.reject(new Error("offline")),
    })
    const load = async (address: string) => {
      const work: Promise<unknown>[] = []
      let answer: Promise<unknown> | undefined
      listener?.({
        request: {
          method: "GET",
          url: `${ORIGIN}${address}`,
          mode: "navigate",
          headers: { has: () => false },
        },
        respondWith: (response: Promise<unknown>) => {
          answer = response
        },
        waitUntil: (promise: Promise<unknown>) => work.push(promise),
      })
      const response = await answer
      await Promise.all(work)
      return response
    }
    expect(await load("/?open=document&id=abc")).toBe(page)
    expect([...kept.keys()]).toEqual(["/"])
    online = false
    expect(await load("/?open=bills")).toBe("the chat")
    expect(await load("/forbidden")).toBe("the chat")
    // Nothing of the sign-in page is kept, so the browser says itself that it is offline.
    expect(await load("/unlock")).toBeUndefined()
  })
})

function memoryStore(): ReceiptStore & { rows: Map<string, Receipt> } {
  const rows = new Map<string, Receipt>()
  return {
    rows,
    put: (entry) => {
      rows.set(entry.probe, entry)
      return Promise.resolve()
    },
    all: () => Promise.resolve([...rows.values()]),
    remove: (ids) => {
      for (const id of ids) rows.delete(id)
      return Promise.resolve()
    },
  }
}

const PROBE =
  '{"v":1,"probe":"0b9f3f3e-4a52-4b5b-9d3a-6f1d7f3c2a10","sentAt":1760000000000}'

describe("push probe notification (#40)", () => {
  test("shows a fixed line with no id, body or count, opening what waits", () => {
    expect(notificationForPush(PROBE)).toEqual({
      title: "eido alert check",
      body: undefined,
      url: "/?open=waiting",
      tag: "eido-probe",
    })
  })

  test.each([
    '{"v":1,"probe":"abc"}',
    '{"v":1,"probe":"abc","sentAt":1,"pending":2}',
    '{"v":1,"probe":"","sentAt":1}',
    `{"v":1,"probe":"${"x".repeat(65)}","sentAt":1}`,
    '{"v":1,"probe":"a b","sentAt":1}',
    '{"v":1,"probe":"<img>","sentAt":1}',
    '{"v":1,"probe":7,"sentAt":1}',
    '{"v":1,"probe":"abc","sentAt":1.5}',
    '{"v":1,"probe":"abc","sentAt":-1}',
    '{"v":2,"probe":"abc","sentAt":1}',
  ])("refuses a malformed probe %s", (payload) => {
    expect(notificationForPush(payload)).toBeNull()
  })
})

describe("push receipt log (#40)", () => {
  test("logs a probe with the device clock and ignores every other push", async () => {
    const store = memoryStore()
    expect(await recordProbeReceipt(store, PROBE, () => 1_234)).toBe(true)
    expect(
      await recordProbeReceipt(store, '{"v":1,"pending":3}', () => 9)
    ).toBe(false)
    expect(await recordProbeReceipt(store, "not json", () => 9)).toBe(false)
    expect(
      await recordProbeReceipt(
        store,
        '{"v":1,"probe":"a b","sentAt":1}',
        () => 9
      )
    ).toBe(false)
    expect([...store.rows.values()]).toEqual([
      { probe: "0b9f3f3e-4a52-4b5b-9d3a-6f1d7f3c2a10", receivedAt: 1_234 },
    ])
  })

  test("uploads the log with the device clock at upload and clears it only once the gate took it", async () => {
    const store = memoryStore()
    await store.put({ probe: "p1", receivedAt: 100 })
    await store.put({ probe: "p2", receivedAt: 200 })
    const bodies: UploadBody[] = []
    expect(
      await uploadProbeReceipts(
        store,
        (body) => {
          bodies.push(body)
          return Promise.resolve(false)
        },
        () => 5_000
      )
    ).toBe(0)
    expect(store.rows.size).toBe(2)
    expect(
      await uploadProbeReceipts(
        store,
        (body) => {
          bodies.push(body)
          return Promise.resolve(true)
        },
        () => 6_000
      )
    ).toBe(2)
    expect(store.rows.size).toBe(0)
    expect(bodies).toEqual([
      {
        deviceNow: 5_000,
        receipts: [
          { probe: "p1", receivedAt: 100 },
          { probe: "p2", receivedAt: 200 },
        ],
      },
      {
        deviceNow: 6_000,
        receipts: [
          { probe: "p1", receivedAt: 100 },
          { probe: "p2", receivedAt: 200 },
        ],
      },
    ])
  })

  test("sends nothing when the log is empty, and at most 200 receipts at a time", async () => {
    const store = memoryStore()
    let posts = 0
    const post = (body: UploadBody) => {
      posts++
      expect(body.receipts.length).toBeLessThanOrEqual(200)
      return Promise.resolve(true)
    }
    expect(await uploadProbeReceipts(store, post, () => 1)).toBe(0)
    expect(posts).toBe(0)
    for (let i = 0; i < 250; i++)
      await store.put({ probe: `p${i}`, receivedAt: i })
    expect(await uploadProbeReceipts(store, post, () => 1)).toBe(200)
    expect(store.rows.size).toBe(50)
    expect(await uploadProbeReceipts(store, post, () => 1)).toBe(50)
    expect(posts).toBe(2)
  })
})

type FakeRequest = { result?: unknown; onsuccess?: () => void }
type FakeTx = {
  oncomplete?: () => void
  onerror?: () => void
  error?: unknown
  objectStore: () => {
    put: (entry: Receipt) => FakeRequest
    getAll: () => FakeRequest
    delete: (id: string) => void
  }
}

/** Just enough IndexedDB for the worker's receipt log: one keyed store, async completion. */
function fakeIndexedDb() {
  const rows = new Map<string, Receipt>()
  let stores = 0
  const db = {
    createObjectStore: () => {
      stores++
    },
    close: () => undefined,
    transaction: (): FakeTx => {
      const tx: FakeTx = {
        objectStore: () => ({
          put: (entry) => {
            rows.set(entry.probe, entry)
            return { result: entry.probe }
          },
          getAll: () => ({ result: [...rows.values()] }),
          delete: (id) => {
            rows.delete(id)
          },
        }),
      }
      setTimeout(() => tx.oncomplete?.(), 0)
      return tx
    },
  }
  return {
    rows,
    created: () => stores,
    indexedDB: {
      open: () => {
        const request: {
          result: typeof db
          onupgradeneeded?: () => void
          onsuccess?: () => void
        } = { result: db }
        setTimeout(() => {
          request.onupgradeneeded?.()
          request.onsuccess?.()
        }, 0)
        return request
      },
    },
  }
}

describe("service worker probe handling (#40)", () => {
  function boot(
    accept: () => boolean,
    badge: (count: number) => Promise<void> = () => Promise.resolve()
  ) {
    const badges: number[] = []
    const workerSource = readFileSync(
      path.join(__dirname, "..", "public", "sw.js"),
      "utf8"
    )
    const listeners = new Map<string, (event: unknown) => void>()
    const shown: { title: string; options: unknown }[] = []
    const posts: {
      url: string
      body: UploadBody
      credentials: unknown
      trace: unknown
    }[] = []
    const db = fakeIndexedDb()
    const worker = {
      location: { origin: ORIGIN },
      registration: {
        showNotification: (title: string, options: unknown) => {
          shown.push({ title, options })
          return Promise.resolve()
        },
      },
      navigator: {
        setAppBadge: (count: number) => {
          badges.push(count)
          return badge(count)
        },
      },
      clients: {
        matchAll: () => Promise.resolve([]),
        claim: () => undefined,
      },
      addEventListener: (name: string, listener: (event: unknown) => void) => {
        listeners.set(name, listener)
      },
    }
    runInNewContext(`${source}\n${workerSource}`, {
      self: worker,
      URL,
      Promise,
      setTimeout,
      indexedDB: db.indexedDB,
      crypto,
      importScripts: () => undefined,
      fetch: (
        url: string,
        init: {
          body: string
          credentials: unknown
          headers: Record<string, unknown>
        }
      ): Promise<{ ok: boolean }> => {
        posts.push({
          url,
          body: JSON.parse(init.body) as UploadBody,
          credentials: init.credentials,
          trace: init.headers[TRACE_HEADER],
        })
        return Promise.resolve({ ok: accept() })
      },
    })
    async function dispatch(name: string, data: object): Promise<void> {
      const listener = listeners.get(name)
      if (listener === undefined) throw new Error(`no ${name} listener`)
      let waited: Promise<unknown> | undefined
      listener({
        ...data,
        waitUntil: (promise: Promise<unknown>) => {
          waited = promise
        },
      })
      await waited
    }
    const push = (payload: string) =>
      dispatch("push", { data: { text: () => payload } })
    return { db, shown, posts, badges, push }
  }

  test("shows the probe, logs its receipt and uploads it to the gate with the session cookie", async () => {
    const w = boot(() => true)
    const before = Date.now()
    await w.push(PROBE)
    expect(w.shown).toEqual([
      {
        title: "eido alert check",
        options: {
          body: undefined,
          tag: "eido-probe",
          renotify: true,
          data: { url: "/?open=waiting" },
        },
      },
    ])
    expect(w.posts).toHaveLength(1)
    const [post] = w.posts
    expect(post?.url).toBe("/api/gate/push/receipts")
    expect(post?.credentials).toBe("same-origin")
    expect(isTraceId(post?.trace)).toBe(true)
    expect(post?.body.receipts).toHaveLength(1)
    expect(post?.body.receipts[0]?.probe).toBe(
      "0b9f3f3e-4a52-4b5b-9d3a-6f1d7f3c2a10"
    )
    const received = post?.body.receipts[0]?.receivedAt ?? 0
    expect(received).toBeGreaterThanOrEqual(before)
    expect(post?.body.deviceNow).toBeGreaterThanOrEqual(received)
    // The gate took it, so the log is empty again.
    expect(w.db.rows.size).toBe(0)
  })

  test("keeps a receipt the gate refused and sends it with the next push's", async () => {
    let accepting = false
    const w = boot(() => accepting)
    await w.push(PROBE)
    expect(w.db.rows.size).toBe(1)
    accepting = true
    await w.push(
      '{"v":1,"probe":"7c1d9b2e-0000-4000-8000-000000000001","sentAt":1760000060000}'
    )
    expect(
      w.posts
        .at(-1)
        ?.body.receipts.map((r) => r.probe)
        .sort()
    ).toEqual([
      "0b9f3f3e-4a52-4b5b-9d3a-6f1d7f3c2a10",
      "7c1d9b2e-0000-4000-8000-000000000001",
    ])
    expect(w.db.rows.size).toBe(0)
  })

  test("logs nothing for a pending-count push and still shows it", async () => {
    const w = boot(() => true)
    await w.push('{"v":1,"pending":2}')
    expect(w.shown).toHaveLength(1)
    expect(w.posts).toEqual([])
    expect(w.db.rows.size).toBe(0)
  })

  test("puts the pending count on the app icon, and no other push touches it", async () => {
    const w = boot(() => true)
    await w.push('{"v":1,"pending":3}')
    await w.push('{"v":1,"execution":"failed"}')
    await w.push('{"v":1,"connector":"stopped"}')
    await w.push('{"v":1,"routine":"result"}')
    await w.push(PROBE)
    expect(w.badges).toEqual([3])
    expect(w.shown).toHaveLength(5)
  })

  test("a browser that refuses the badge still shows the alert", async () => {
    const w = boot(
      () => true,
      () => Promise.reject(new Error("not allowed"))
    )
    await expect(w.push('{"v":1,"pending":1}')).resolves.toBeUndefined()
    expect(w.shown).toHaveLength(1)
  })
})
