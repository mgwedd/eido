import { beforeAll, beforeEach, describe, expect, it } from "vitest"
import { ReaderError } from "./errors.ts"
import { fakeDrive, LINK } from "./fake-drive.test-support.ts"
import type { FakeDrive } from "./fake-drive.test-support.ts"
import { MAX_FILE_BYTES, NO_ACCOUNT, openFolder } from "./reader.ts"

const text = (data: Uint8Array) => Buffer.from(data).toString("utf8")

/** A revision's blocks from the one asked for, as the server pages them. */
const pageOf = <B extends { Index: number }>(
  request: { url: string },
  blocks: B[]
): B[] => {
  const from = Number(new URL(request.url).searchParams.get("FromBlockIndex"))
  return blocks.filter((block) => block.Index >= from)
}

async function failure(work: Promise<unknown>): Promise<string> {
  try {
    await work
  } catch (error) {
    if (error instanceof ReaderError) return error.code
    throw error
  }
  throw new Error("nothing failed")
}

describe("a view-only folder", () => {
  let drive: FakeDrive
  beforeAll(async () => {
    drive = await fakeDrive({
      root: {
        name: "Shared with eido",
        folder: [
          { name: "notes.txt", content: "the first note" },
          { name: "empty.txt", content: "" },
          {
            name: "Trips",
            folder: [
              { name: "japan.md", content: "x".repeat(2500) + "end" },
              { name: "Deeper", folder: [{ name: "a.txt", content: "deep" }] },
            ],
          },
        ],
      },
      blockSize: 1000,
    })
  }, 60_000)
  beforeEach(() => {
    drive.requests.length = 0
    drive.intercept(() => undefined)
  })
  const open = () => openFolder({ url: LINK }, { fetch: drive.fetch })

  it("lists every file under the folder, by decrypted name", async () => {
    const folder = await open()
    expect(folder.name).toBe("Shared with eido")
    const listing = await folder.list()
    expect(listing).toMatchObject({ unreadable: 0, truncated: false })
    expect(listing.files.map((file) => file.name).sort()).toEqual([
      "a.txt",
      "empty.txt",
      "japan.md",
      "notes.txt",
    ])
    expect(listing.files.find((file) => file.name === "notes.txt")).toEqual({
      id: drive.id("notes.txt"),
      revision: expect.stringContaining("rev-") as unknown,
      name: "notes.txt",
      path: [],
      mediaType: "text/plain",
      size: 14,
      modifiedAt: "2026-12-01T10:00:00.000Z",
    })
    expect(listing.files.find((file) => file.name === "a.txt")?.path).toEqual([
      "Trips",
      "Deeper",
    ])
  })

  it("dates a file by when Proton got it when its claimed date is past the year 9999 or none", async () => {
    const odd = await fakeDrive({
      root: {
        name: "Shared with eido",
        folder: [
          {
            name: "far.txt",
            content: "a",
            modified: "+012026-12-01T10:00:00Z",
          },
          { name: "none.txt", content: "b", modified: "soon" },
        ],
      },
      blockSize: 1000,
    })
    const folder = await openFolder({ url: LINK }, { fetch: odd.fetch })
    const { files } = await folder.list()
    expect(
      files.map(({ name, modifiedAt }) => [name, modifiedAt]).sort()
    ).toEqual([
      ["far.txt", "2025-10-09T08:53:20.000Z"],
      ["none.txt", "2025-10-09T08:53:20.000Z"],
    ])
  }, 60_000)

  it("reads a file whole, across its blocks", async () => {
    const folder = await open()
    await folder.list()
    expect(text(await folder.read(drive.id("notes.txt")))).toBe(
      "the first note"
    )
    expect(text(await folder.read(drive.id("japan.md")))).toBe(
      "x".repeat(2500) + "end"
    )
    expect(text(await folder.read(drive.id("empty.txt")))).toBe("")
  })

  it("sends only reads, names itself, and never sends the link's password", async () => {
    const folder = await open()
    await folder.list()
    await folder.read(drive.id("notes.txt"))
    const sent = drive.requests.map(
      (request) => `${request.method} ${new URL(request.url).pathname}`
    )
    expect(sent.filter((line) => !line.startsWith("GET "))).toEqual(
      sent.filter((line) => /^POST .*\/(auth|links)$/.test(line))
    )
    for (const request of drive.requests) {
      expect(request.headers.get("x-pm-appversion")).toBe(
        "external-drive-eido@0.1.0-alpha"
      )
      expect(request.url + request.body).not.toContain("urlPassword1")
    }
  })

  it("reads nothing before a listing has met it, and nothing the listing did not meet", async () => {
    const folder = await open()
    expect(await failure(folder.read(drive.id("notes.txt")))).toBe("not_listed")
    await folder.list()
    drive.requests.length = 0
    for (const id of [
      "volume-1~item999",
      "../../etc/passwd",
      drive.id("Trips"),
      drive.id("Shared with eido"),
    ])
      expect(await failure(folder.read(id))).toBe("not_listed")
    expect(drive.requests).toEqual([])
  })

  it("refuses a block that was changed on the way", async () => {
    const folder = await open()
    await folder.list()
    drive.intercept((request) =>
      request.url.includes("storage.")
        ? new Response(new Uint8Array(40))
        : undefined
    )
    expect(await failure(folder.read(drive.id("notes.txt")))).toBe("unreadable")
  }, 60_000)

  it("refuses to fetch a block from anywhere but Proton", async () => {
    const folder = await open()
    await folder.list()
    drive.intercept((request) =>
      request.url.includes("/revisions/")
        ? Response.json({
            Code: 1000,
            Revision: {
              ManifestSignature: null,
              Thumbnails: [],
              Blocks: pageOf(request, [
                {
                  Index: 1,
                  Hash: "",
                  BareURL: "https://proton.me.example.invalid/block",
                  Token: "t",
                },
              ]),
            },
          })
        : undefined
    )
    expect(await failure(folder.read(drive.id("notes.txt")))).toBe("not_a_read")
    expect(
      drive.requests.some((request) => request.url.includes("example.invalid"))
    ).toBe(false)
  }, 60_000)

  it("stops asking when a folder's pages never end", async () => {
    const folder = await openFolder(
      { url: LINK },
      { fetch: drive.fetch, maxItems: 5 }
    )
    drive.requests.length = 0
    drive.intercept((request) =>
      request.url.includes("/children")
        ? Response.json({
            Code: 1000,
            LinkIDs: [],
            More: true,
            AnchorID: "again",
          })
        : undefined
    )
    expect(await failure(folder.list())).toBe("too_many_requests")
    expect(drive.requests.length).toBeLessThan(40)
  })

  it("says it stopped when the folder holds more than it visits", async () => {
    const folder = await openFolder(
      { url: LINK },
      { fetch: drive.fetch, maxItems: 2 }
    )
    const listing = await folder.list()
    expect(listing.truncated).toBe(true)
    expect(listing.files.length).toBeLessThanOrEqual(2)
  })

  it("is unreachable when Proton answers with an error of its own", async () => {
    drive.intercept(() => new Response("no", { status: 401 }))
    expect(["unreachable", "link_refused"]).toContain(await failure(open()))
  })
})

describe("what the server says about an item", () => {
  it("is not believed when it names another place, and an unreadable name is counted", async () => {
    const drive = await fakeDrive({
      root: {
        name: "Root",
        folder: [
          { name: "good.txt", content: "a" },
          { name: "elsewhere.txt", content: "b" },
          { name: "garbled.txt", content: "c" },
          { name: "trashed.txt", content: "d" },
        ],
      },
    })
    const link = (value: Record<string, unknown>) =>
      value["Link"] as Record<string, unknown>
    drive.alter("elsewhere.txt", (value) => {
      link(value)["ParentLinkID"] = "item999"
    })
    drive.alter("garbled.txt", (value) => {
      link(value)["Name"] = "not a message"
    })
    drive.alter("trashed.txt", (value) => {
      link(value)["TrashTime"] = 1_760_000_100
    })
    const folder = await openFolder({ url: LINK }, { fetch: drive.fetch })
    const listing = await folder.list()
    expect(listing.files.map((file) => file.name)).toEqual(["good.txt"])
    expect(listing.unreadable).toBe(2)
    expect(await failure(folder.read(drive.id("elsewhere.txt")))).toBe(
      "not_listed"
    )
  })

  it("stops a file that is too large, by its listed size and by what arrives", async () => {
    const drive = await fakeDrive({
      root: {
        name: "Root",
        folder: [
          { name: "big.txt", content: new Uint8Array(MAX_FILE_BYTES + 10) },
          { name: "said-big.txt", content: "small" },
        ],
      },
    })
    drive.alter("said-big.txt", (value) => {
      const file = value["File"] as {
        ActiveRevision: { EncryptedSize: number }
      }
      file.ActiveRevision.EncryptedSize = MAX_FILE_BYTES * 2
    })
    const folder = await openFolder({ url: LINK }, { fetch: drive.fetch })
    await folder.list()
    expect(await failure(folder.read(drive.id("big.txt")))).toBe("too_large")
    expect(await failure(folder.read(drive.id("said-big.txt")))).toBe(
      "too_large"
    )
  }, 60_000)
})

describe("trouble on the way", () => {
  it.each([
    [429, "rate_limited"],
    [503, "unreachable"],
  ])(
    "a listing that Proton answers with %s is %s, not an empty folder",
    async (status, code) => {
      const drive = await fakeDrive({
        root: { name: "Root", folder: [{ name: "a.txt", content: "a" }] },
      })
      const folder = await openFolder({ url: LINK }, { fetch: drive.fetch })
      drive.intercept((request) =>
        request.url.endsWith("/links")
          ? new Response("", { status, headers: { "retry-after": "0" } })
          : undefined
      )
      expect(await failure(folder.list())).toBe(code)
    },
    60_000
  )
})

it("has no account to offer the SDK", async () => {
  expect(await NO_ACCOUNT.hasProtonAccount("a@example.invalid")).toBe(false)
  expect(await failure(NO_ACCOUNT.getOwnPrimaryAddress())).toBe("not_a_read")
  expect(await failure(NO_ACCOUNT.getOwnAddresses())).toBe("not_a_read")
})

describe("opening a link", () => {
  const root = { name: "Root", folder: [] }

  it("takes the password the owner put on it, and refuses a wrong one", async () => {
    const drive = await fakeDrive({ root, password: "own words" })
    const open = (password?: string) =>
      openFolder(
        { url: LINK, ...(password === undefined ? {} : { password }) },
        { fetch: drive.fetch }
      )
    expect((await open("own words")).name).toBe("Root")
    expect(await failure(open("wrong"))).toBe("link_refused")
    expect(await failure(open())).toBe("link_refused")
  })

  it.each([
    ["edit", 6],
    ["administer", 22],
    ["something new", 1023],
  ])("refuses a link that lets people %s", async (_name, permissions) => {
    const drive = await fakeDrive({ root, permissions })
    expect(
      await failure(openFolder({ url: LINK }, { fetch: drive.fetch }))
    ).toBe("not_view_only")
  })

  it("refuses an old kind of link", async () => {
    const drive = await fakeDrive({ root, flags: 0 })
    expect(
      await failure(openFolder({ url: LINK }, { fetch: drive.fetch }))
    ).toBe("not_a_folder")
  })

  it("refuses a link to one file", async () => {
    const drive = await fakeDrive({ root })
    drive.alter("Root", (value) => {
      ;(value["Link"] as Record<string, unknown>)["Type"] = 3
    })
    expect(
      await failure(openFolder({ url: LINK }, { fetch: drive.fetch }))
    ).toBe("not_a_folder")
  })

  it.each([
    "https://drive.proton.me/urls/ABC",
    "https://drive.proton.me.example.invalid/urls/ABC#pass",
    "http://drive.proton.me/urls/ABC#pass",
    "https://drive.proton.me/u/0/folder#pass",
    "not a link",
  ])("takes no link like %s", async (url) => {
    const drive = await fakeDrive({ root })
    expect(await failure(openFolder({ url }, { fetch: drive.fetch }))).toBe(
      "bad_link"
    )
    expect(drive.requests).toEqual([])
  })
})
