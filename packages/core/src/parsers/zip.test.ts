import { describe, expect, it } from "vitest"
import { zip } from "./fixtures.test-support"
import { ParseFailed } from "./types"
import { openZip, ZIP_LIMITS } from "./zip"

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** The failure `run` throws, as `[reason, detail]`. */
function refusal(run: () => unknown): [string, string] {
  try {
    run()
  } catch (error) {
    if (error instanceof ParseFailed) return [error.reason, error.message]
    throw error
  }
  throw new Error("expected a ParseFailed")
}

describe("openZip", () => {
  it("lists entries and reads stored and deflated ones", () => {
    const archive = openZip(
      zip([
        { name: "a.txt", data: "Lorem ipsum", stored: true },
        { name: "dir/b.xml", data: "<x>dolor</x>".repeat(50) },
      ])
    )
    expect(archive.names).toEqual(["a.txt", "dir/b.xml"])
    expect(decode(archive.read("a.txt"))).toBe("Lorem ipsum")
    expect(decode(archive.read("dir/b.xml"))).toBe("<x>dolor</x>".repeat(50))
  })

  it("refuses an entry that is not there", () => {
    const archive = openZip(zip([{ name: "a.txt", data: "x" }]))
    expect(refusal(() => archive.read("b.txt"))).toEqual([
      "malformed",
      "the archive has no entry b.txt",
    ])
  })

  it("refuses an entry declared larger than its ratio allows (a zip bomb)", () => {
    // 2 MiB of zeros deflates to about 2 KiB: a ratio near 1000.
    const bomb = zip([
      { name: "bomb.xml", data: new Uint8Array(2 * 1024 * 1024) },
    ])
    expect(refusal(() => openZip(bomb))).toEqual([
      "oversize",
      "entry bomb.xml expands more than 200 times (a zip bomb)",
    ])
  })

  it("refuses an archive whose entries expand past the total limit", () => {
    const archive = zip([
      { name: "a", data: "x".repeat(600), stored: true },
      { name: "b", data: "y".repeat(600), stored: true },
    ])
    expect(
      refusal(() => openZip(archive, { ...ZIP_LIMITS, totalBytes: 1000 }))
    ).toEqual([
      "oversize",
      "the archive expands to more than 1000 bytes (a zip bomb)",
    ])
  })

  it("refuses an entry declared larger than the entry limit", () => {
    const archive = zip([{ name: "a", data: "x".repeat(100), stored: true }])
    expect(
      refusal(() => openZip(archive, { ...ZIP_LIMITS, entryBytes: 99 }))
    ).toEqual(["oversize", "entry a expands to 100 bytes, more than 99 bytes"])
  })

  it("refuses more entries than the limit", () => {
    const archive = zip([
      { name: "a", data: "1" },
      { name: "b", data: "2" },
      { name: "c", data: "3" },
    ])
    expect(
      refusal(() => openZip(archive, { ...ZIP_LIMITS, entries: 2 }))
    ).toEqual(["oversize", "3 archive entries, more than 2"])
  })

  it("stops inflating an entry that lies about its size, at the size it declares", () => {
    // Declares 1 KiB, inflates to 1 MiB: the ratio check passes, inflation stops at 1 KiB.
    const liar = zip([
      {
        name: "liar.xml",
        data: new Uint8Array(1024 * 1024),
        declaredSize: 1024,
      },
    ])
    const archive = openZip(liar)
    expect(refusal(() => archive.read("liar.xml"))).toEqual([
      "oversize",
      "entry liar.xml expands past its declared 1024 bytes (a zip bomb)",
    ])
  })

  it("stops reading once the archive's inflated bytes pass the read limit", () => {
    const archive = openZip(
      zip([
        { name: "a", data: "x".repeat(60) },
        { name: "b", data: "y".repeat(60) },
      ]),
      { ...ZIP_LIMITS, readBytes: 100 }
    )
    expect(decode(archive.read("a"))).toBe("x".repeat(60))
    expect(refusal(() => archive.read("b"))).toEqual([
      "oversize",
      "reading b passes 100 bytes inflated",
    ])
  })

  it("never opens a nested archive", () => {
    const inner = zip([{ name: "inner.xml", data: "<x/>" }])
    const archive = openZip(zip([{ name: "outer.xml", data: inner }]))
    expect(refusal(() => archive.read("outer.xml"))).toEqual([
      "unsupported",
      "entry outer.xml is a nested archive, which is not opened",
    ])
  })

  it("refuses an encrypted entry", () => {
    const archive = zip([{ name: "secret.xml", data: "x", flags: 1 }])
    expect(refusal(() => openZip(archive))).toEqual([
      "unsupported",
      "entry secret.xml is encrypted",
    ])
  })

  it("refuses a name that appears twice", () => {
    const archive = zip([
      { name: "a.xml", data: "1" },
      { name: "a.xml", data: "2" },
    ])
    expect(refusal(() => openZip(archive))).toEqual([
      "malformed",
      "entry a.xml appears twice",
    ])
  })

  it("refuses an entry whose checksum does not match", () => {
    const bytes = zip([{ name: "a.txt", data: "Lorem", stored: true }])
    // The stored data starts after the 30-byte local header and the 5-byte name.
    bytes[35] = "X".charCodeAt(0)
    expect(refusal(() => openZip(bytes).read("a.txt"))).toEqual([
      "malformed",
      "entry a.txt fails its checksum",
    ])
  })

  it("refuses an entry that inflates short of its declared size", () => {
    const archive = openZip(zip([{ name: "a", data: "xy", declaredSize: 3 }]))
    expect(refusal(() => archive.read("a"))).toEqual([
      "malformed",
      "entry a does not match its declared size",
    ])
  })

  it("refuses deflate data that does not inflate", () => {
    const bytes = zip([{ name: "a", data: "Lorem ipsum dolor sit amet" }])
    bytes.fill(0xff, 31, 40) // inside the deflate stream
    expect(refusal(() => openZip(bytes).read("a"))).toEqual([
      "malformed",
      "entry a does not inflate",
    ])
  })

  it.each([
    [
      "bytes that are not an archive",
      new TextEncoder().encode("Lorem ipsum dolor sit amet"),
    ],
    ["an empty file", new Uint8Array(0)],
  ])("refuses %s as malformed", (_, bytes) => {
    expect(refusal(() => openZip(bytes))[0]).toBe("malformed")
  })

  it("refuses a truncated central directory", () => {
    const bytes = zip([{ name: "a", data: "x" }])
    const view = new DataView(bytes.buffer)
    const end = bytes.length - 22
    view.setUint32(end + 12, 1000, true) // directory size runs past the end record
    expect(refusal(() => openZip(bytes))).toEqual([
      "malformed",
      "the central directory runs past the end of the archive",
    ])
  })

  it("refuses a damaged directory entry and a damaged local header", () => {
    const bytes = zip([{ name: "a", data: "x" }])
    const end = bytes.length - 22
    const directory = new DataView(bytes.buffer).getUint32(end + 16, true)
    const damagedDirectory = bytes.slice()
    damagedDirectory[directory] = 0
    expect(refusal(() => openZip(damagedDirectory))).toEqual([
      "malformed",
      "central directory entry 1 is damaged",
    ])
    const damagedLocal = bytes.slice()
    damagedLocal[0] = 0
    expect(refusal(() => openZip(damagedLocal).read("a"))).toEqual([
      "malformed",
      "the local header of a is damaged",
    ])
  })

  it.each([
    ["ZIP64", 10, 0xffff, "unsupported", "ZIP64 archives are not read"],
    ["split", 4, 1, "unsupported", "split archives are not read"],
  ])("refuses a %s archive", (_, field, value, reason, detail) => {
    const bytes = zip([{ name: "a", data: "x" }])
    new DataView(bytes.buffer).setUint16(bytes.length - 22 + field, value, true)
    expect(refusal(() => openZip(bytes))).toEqual([reason, detail])
  })

  it("refuses a compression method other than stored or deflate", () => {
    const bytes = zip([{ name: "a", data: "x", stored: true }])
    const end = bytes.length - 22
    const directory = new DataView(bytes.buffer).getUint32(end + 16, true)
    new DataView(bytes.buffer).setUint16(directory + 10, 12, true) // bzip2
    expect(refusal(() => openZip(bytes).read("a"))).toEqual([
      "unsupported",
      "entry a uses compression method 12",
    ])
  })
})
