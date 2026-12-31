import {
  validateGateProtonDrivePrepared,
  validateGateProtonDriveView,
} from "@eido/schemas"
import type {
  GateProtonDriveSettings,
  ProtonDriveLinkSecret,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { canonicalize, payloadHash } from "../canonical"
import { createSeen } from "../health/seen"
import type { GateRequest, Reply } from "../http"
import {
  auditRows,
  controlAuthorization,
  setup,
  WEBAUTHN,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import { FILE } from "./fake-reader.test-support"
import { DriveError } from "./reader"
import type { DriveFailure, DriveLink, DriveReader } from "./reader"
import {
  completeDriveRoute,
  driveDataRoute,
  getDrive,
  lookDriveRoute,
  prepareDriveRoute,
} from "./routes"
import type { DriveRouteState } from "./routes"
import { driveSettings } from "./settings"

const TRIPS = { id: "trips", name: "Trips", token: "TOKEN1" }
const HOME = { id: "home", name: "Home", token: "TOKEN2" }
const TRIPS_KEY = { id: "trips", key: "trips-link-key", password: "own words" }
const HOME_KEY = { id: "home", key: "home-link-key" }
const LISTING = { files: [FILE], unreadable: 0, truncated: false }

function request(value: unknown, path = "/proton-drive"): GateRequest {
  return {
    method: "POST",
    path,
    query: new URLSearchParams(),
    headers: {},
    body: () =>
      Promise.resolve({
        ok: true,
        text: typeof value === "string" ? value : JSON.stringify(value),
      }),
  }
}

let env: Setup
let vault: InMemoryVault
let state: DriveRouteState
let opened: DriveLink[]
let fails: DriveFailure | undefined
let closed: number
let listing: typeof LISTING

beforeEach(() => {
  env = setup()
  vault = new InMemoryVault()
  opened = []
  fails = undefined
  closed = 0
  listing = LISTING
  const answer = <T>(link: DriveLink, value: T): Promise<T> => {
    opened.push(link)
    return fails === undefined
      ? Promise.resolve(value)
      : Promise.reject(new DriveError(fails))
  }
  const drive: DriveReader = {
    list: (link) => answer(link, listing),
    read: (link) => answer(link, "aGVsbG8="),
    close: () => {
      closed += 1
    },
  }
  state = { db: env.db, vault, webAuthn: WEBAUTHN, drive }
})
afterEach(() => {
  env.cleanup()
})

/** A change made from the folders in force, as the phone sends it. */
const asked = (settings: unknown) => ({
  settings,
  replaces: payloadHash(driveSettings.approved(env.db)),
})

/** Prepares and signs the folders as the phone does, sending the secrets beside them. */
async function sign(
  settings: GateProtonDriveSettings,
  secrets: ProtonDriveLinkSecret[] = []
): Promise<Reply> {
  const prepared = validateGateProtonDrivePrepared(
    (await prepareDriveRoute(request(asked(settings)), state)).body
  )
  if (!prepared.ok) throw new Error(prepared.errors.join("; "))
  const authorization = controlAuthorization(env.db, {
    ...prepared.value,
    payload: canonicalize(prepared.value.settings),
  }).request
  return completeDriveRoute(
    request({ settings, secrets, authorization }),
    state
  )
}
async function view() {
  const parsed = validateGateProtonDriveView((await getDrive(state)).body)
  if (!parsed.ok) throw new Error(parsed.errors.join("; "))
  return parsed.value
}
const data = (path: string, body: unknown) =>
  driveDataRoute(request(body, `/proton-drive/${path}`), state)
const folders = () =>
  driveDataRoute(
    { ...request({}, "/proton-drive/folders"), method: "GET" },
    state
  )
const driveRows = () =>
  auditRows(env.db)
    .map((row) => String(row.action))
    .filter((action) => action.startsWith("drive."))

describe("before the owner signs anything", () => {
  it("opens nothing, for core or for the phone", async () => {
    expect(await view()).toEqual({
      verified: true,
      settings: { folders: [] },
      locked: [],
    })
    expect((await folders())?.body).toEqual({ folders: [] })
    expect((await data("list", { folder: "trips" }))?.status).toBe(403)
    expect(
      (await data("read", { folder: "trips", file: FILE.id }))?.status
    ).toBe(403)
    expect(
      (await lookDriveRoute(request({ folder: "trips" }), state)).status
    ).toBe(403)
    expect(opened).toEqual([])
    expect(driveRows()).toEqual([])
  })
})

describe("signing folders", () => {
  it("signs the public half of each link and keeps the secret half in the vault", async () => {
    const settings = { folders: [TRIPS, HOME] }
    const reply = await prepareDriveRoute(request(asked(settings)), state)
    expect(reply.body).toMatchObject({
      purpose: "policy.set",
      target: "proton-drive",
      payloadHash: payloadHash(settings),
      settings,
    })
    expect(await sign(settings, [TRIPS_KEY, HOME_KEY])).toEqual({
      status: 200,
      body: { saved: true },
    })
    const shown = await view()
    expect(shown).toEqual({ verified: true, settings, locked: [] })
    const dump = env.db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((row) =>
        JSON.stringify(
          env.db.prepare(`SELECT * FROM "${String(row["name"])}"`).all(),
          (_key, value: unknown) =>
            typeof value === "bigint" ? String(value) : value
        )
      )
      .join("\n")
    expect(dump).toContain("TOKEN1")
    for (const secret of ["trips-link-key", "own words", "home-link-key"]) {
      expect(dump).not.toContain(secret)
      expect(JSON.stringify(shown)).not.toContain(secret)
    }
  })

  it("keeps a folder's link when another is added, and deletes it when the folder goes", async () => {
    await sign({ folders: [TRIPS] }, [TRIPS_KEY])
    expect((await sign({ folders: [TRIPS, HOME] }, [HOME_KEY])).status).toBe(
      200
    )
    await data("list", { folder: "trips" })
    expect(opened).toEqual([
      { token: "TOKEN1", key: "trips-link-key", password: "own words" },
    ])
    const before = closed
    expect((await sign({ folders: [HOME] })).status).toBe(200)
    expect(closed).toBe(before + 1)
    expect((await data("list", { folder: "trips" }))?.status).toBe(403)
    // Signed again with no secret, it has none: the old one was deleted.
    expect((await sign({ folders: [TRIPS] })).status).toBe(400)
    expect((await sign({ folders: [] })).status).toBe(200)
    expect(
      await vault.get({
        connector: "proton-drive",
        kind: "password",
        client: "read",
      })
    ).toBeUndefined()
  })

  it("never opens a new link with the old link's secret", async () => {
    await sign({ folders: [TRIPS] }, [TRIPS_KEY])
    const moved = { folders: [{ ...TRIPS, token: "TOKEN9" }] }
    expect((await sign(moved)).status).toBe(400)
    expect((await sign(moved, [{ id: "trips", key: "new-key" }])).status).toBe(
      200
    )
    await data("list", { folder: "trips" })
    expect(opened).toEqual([{ token: "TOKEN9", key: "new-key" }])
  })

  it("stores nothing without a signature, and repeats no secret it refuses", async () => {
    const reply = await completeDriveRoute(
      request({
        settings: { folders: [TRIPS] },
        secrets: [TRIPS_KEY],
        authorization: {
          id: "ctl-1",
          nonce: "N".repeat(43),
          assertion: {
            credentialId: "AAAA",
            clientDataJSON: "AAAA",
            authenticatorData: "AAAA",
            signature: "AAAA",
          },
        },
      }),
      state
    )
    expect(reply.status).toBe(409)
    const bad = await sign({ folders: [TRIPS] }, [
      { id: "trips", key: "has spaces in it" },
    ])
    expect(bad.status).toBe(400)
    expect(JSON.stringify(bad)).not.toContain("has spaces")
    expect((await view()).settings.folders).toEqual([])
  })

  it.each([
    ["two folders with one id", { folders: [TRIPS, { ...HOME, id: "trips" }] }],
    ["one link twice", { folders: [TRIPS, { ...HOME, token: "TOKEN1" }] }],
    ["the whole link", { folders: [{ ...TRIPS, token: "TOKEN1#secret" }] }],
    ["an unknown field", { folders: [{ ...TRIPS, key: "x" }] }],
    ["text that is not JSON", "{"],
  ])("refuses to prepare %s", async (_name, settings) => {
    const body = typeof settings === "string" ? settings : asked(settings)
    expect((await prepareDriveRoute(request(body), state)).status).toBe(400)
  })

  it("refuses a change made from folders that are no longer the ones in force", async () => {
    const stale = asked({ folders: [TRIPS, HOME] })
    await sign({ folders: [TRIPS] }, [TRIPS_KEY])
    const reply = await prepareDriveRoute(request(stale), state)
    expect(reply).toMatchObject({ status: 409, body: { code: "stale" } })
  })

  it("needs a vault that answers, and a passkey setup", async () => {
    expect((await completeDriveRoute(request("{"), state)).status).toBe(400)
    vi.spyOn(vault, "set").mockRejectedValue(new Error("own words"))
    expect(await sign({ folders: [TRIPS] }, [TRIPS_KEY])).toEqual({
      status: 503,
      body: {
        code: "unavailable",
        message: "the vault did not take the change",
      },
    })
    expect((await view()).locked).toEqual(["trips"])
    expect((await data("list", { folder: "trips" }))?.status).toBe(503)
    vi.spyOn(vault, "get").mockRejectedValue(new Error("locked"))
    expect((await getDrive(state)).status).toBe(503)
    expect((await sign({ folders: [TRIPS] }, [TRIPS_KEY])).status).toBe(503)
    delete state.webAuthn
    expect((await sign({ folders: [TRIPS] }, [TRIPS_KEY])).status).toBe(503)
    delete state.vault
    expect((await sign({ folders: [TRIPS] }, [TRIPS_KEY])).status).toBe(503)
    expect((await view()).locked).toEqual(["trips"])
  })

  it("treats a vault entry it cannot parse as no link", async () => {
    await sign({ folders: [TRIPS] }, [TRIPS_KEY])
    const key = {
      connector: "proton-drive",
      kind: "password",
      client: "read",
    } as const
    for (const text of ["{", "3", '{"trips":{"token":"TOKEN1"}}']) {
      await vault.set(key, text)
      expect((await view()).locked).toEqual(["trips"])
    }
  })
})

describe("a signed folder", () => {
  beforeEach(async () => {
    await sign({ folders: [TRIPS] }, [TRIPS_KEY])
  })

  it("is listed and read by id, with an audit row each and no link in any answer", async () => {
    const answers = [
      await folders(),
      await data("list", { folder: "trips" }),
      await data("read", { folder: "trips", file: FILE.id }),
      await lookDriveRoute(request({ folder: "trips" }), state),
    ]
    expect(answers.map((reply) => reply?.body)).toEqual([
      { folders: [{ id: "trips", name: "Trips" }] },
      LISTING,
      { contentBase64: "aGVsbG8=" },
      LISTING,
    ])
    expect(JSON.stringify(answers)).not.toMatch(/TOKEN1|trips-link-key/)
    const rows = auditRows(env.db).filter((row) =>
      /^drive\.(list|read)$/.test(String(row.action))
    )
    expect(rows.map((row) => [row.actor, row.action, row.target])).toEqual([
      ["data-plane", "drive.list", "trips"],
      ["data-plane", "drive.read", "trips"],
      ["approver", "drive.list", "trips"],
    ])
  })

  it("keeps how the folder's last read went, and nothing of one file's trouble", async () => {
    const seen = createSeen()
    state.seen = seen
    const list = () => data("list", { folder: "trips" })
    await list()
    expect(seen.drive.get("trips")).toEqual({
      outcome: "ok",
      times: 1,
      partly: false,
    })
    fails = "unreadable"
    await data("read", { folder: "trips", file: FILE.id })
    expect(seen.drive.get("trips")?.outcome).toBe("ok")
    fails = "reader_failed"
    await list()
    await list()
    expect(seen.drive.get("trips")).toMatchObject({
      outcome: "reader_failed",
      times: 2,
    })
    fails = undefined
    listing = { ...LISTING, unreadable: 1 }
    await list()
    await data("read", { folder: "trips", file: FILE.id })
    // Reading a file well does not make the listing whole.
    expect(seen.drive.get("trips")).toMatchObject({
      outcome: "ok",
      partly: true,
    })
    listing = LISTING
    await list()
    expect(seen.drive.get("trips")?.partly).toBe(false)
  })

  it("says in plain words why it could not be read, and audits that too", async () => {
    fails = "not_view_only"
    const reply = await lookDriveRoute(request({ folder: "trips" }), state)
    expect(reply).toEqual({
      status: 503,
      body: {
        code: "unavailable",
        message: "the link lets people edit, so eido will not use it",
      },
    })
    expect(driveRows()).toContain("drive.list.failed.not_view_only")
    expect(driveRows()).not.toContain("drive.list")
    fails = "timeout"
    expect((await data("list", { folder: "trips" }))?.status).toBe(504)
    // A trouble with one file is told apart from Proton being out of reach.
    for (const [code, status] of [
      ["not_listed", 404],
      ["too_large", 404],
      ["unreadable", 404],
      ["unreachable", 503],
    ] as const) {
      fails = code
      expect(
        (await data("read", { folder: "trips", file: FILE.id }))?.status
      ).toBe(status)
    }
  })

  it("is not readable once the stored folders were changed outside a ceremony", async () => {
    env.db.exec(
      `UPDATE approved_proton_drive SET payload_json = '{"folders":[]}'`
    )
    expect(await view()).toMatchObject({ verified: false })
    expect((await folders())?.status).toBe(503)
    expect((await data("list", { folder: "trips" }))?.status).toBe(503)
    expect(opened).toEqual([])
  })

  it("answers only requests it knows", async () => {
    expect((await data("list", { folder: "../x" }))?.status).toBe(400)
    expect((await data("list", "{"))?.status).toBe(400)
    expect((await data("read", { folder: "trips" }))?.status).toBe(400)
    expect((await data("read", "{"))?.status).toBe(400)
    expect(await data("write", {})).toBeUndefined()
    expect(
      await driveDataRoute(
        { ...request({}, "/proton-drive/list"), method: "GET" },
        state
      )
    ).toBeUndefined()
  })
})
