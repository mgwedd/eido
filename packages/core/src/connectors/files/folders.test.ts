import { describe, expect, it } from "vitest"
import { listFolders, MAX_FOLDERS, MAX_FOLDER_READS } from "./folders"
import type { ListedDirectory } from "./folders"

const dir = (name: string) => ({ name, kind: "directory" as const })
const file = (name: string) => ({ name, kind: "file" as const })

/** A tree as `path -> listing`; an absent path throws like an unreadable folder. */
function tree(listings: Record<string, ListedDirectory>) {
  const reads: string[] = []
  const list = (path: string): Promise<ListedDirectory> => {
    reads.push(path)
    const listed = listings[path]
    return listed === undefined
      ? Promise.reject(new Error("unreadable"))
      : Promise.resolve(listed)
  }
  return { list, reads }
}

describe("listFolders", () => {
  it("returns nested folders as sorted root-relative paths and leaves files out", async () => {
    const { list } = tree({
      "": {
        entries: [dir("Taxes"), file("notes.md"), dir("Archive")],
        truncated: false,
      },
      Taxes: { entries: [dir("2026"), file("w2.pdf")], truncated: false },
      Archive: { entries: [], truncated: false },
      "Taxes/2026": { entries: [], truncated: false },
    })
    await expect(listFolders(list)).resolves.toEqual({
      folders: ["Archive", "Taxes", "Taxes/2026"],
      truncated: false,
    })
  })

  it("fails when the root cannot be listed", async () => {
    const { list } = tree({})
    await expect(listFolders(list)).rejects.toThrow("unreadable")
  })

  it("skips a folder it cannot read, keeps the others and reports the list as truncated", async () => {
    const { list } = tree({
      "": { entries: [dir("Open"), dir("Locked")], truncated: false },
      Open: { entries: [dir("Inner")], truncated: false },
      "Open/Inner": { entries: [], truncated: false },
    })
    await expect(listFolders(list)).resolves.toEqual({
      folders: ["Locked", "Open", "Open/Inner"],
      truncated: true,
    })
  })

  it("reports truncation when the helper cut a listing short", async () => {
    const { list } = tree({
      "": { entries: [dir("A")], truncated: true },
      A: { entries: [], truncated: false },
    })
    await expect(listFolders(list)).resolves.toEqual({
      folders: ["A"],
      truncated: true,
    })
  })

  it("leaves out a folder whose path the gate would refuse and reports truncation", async () => {
    const { list, reads } = tree({
      "": {
        entries: [dir("ok"), dir("trailing."), dir("a:b"), dir("nul")],
        truncated: false,
      },
      ok: { entries: [], truncated: false },
    })
    await expect(listFolders(list)).resolves.toEqual({
      folders: ["ok"],
      truncated: true,
    })
    expect(reads).toEqual(["", "ok"])
  })

  it("stops reading after the read limit and reports truncation", async () => {
    const listings: Record<string, ListedDirectory> = {
      "": {
        entries: Array.from({ length: MAX_FOLDER_READS + 5 }, (_, i) =>
          dir(`d${i}`)
        ),
        truncated: false,
      },
    }
    for (let i = 0; i < MAX_FOLDER_READS + 5; i += 1)
      listings[`d${i}`] = { entries: [], truncated: false }
    const { list, reads } = tree(listings)
    const result = await listFolders(list)
    expect(reads).toHaveLength(MAX_FOLDER_READS)
    expect(result.truncated).toBe(true)
    expect(result.folders).toHaveLength(MAX_FOLDER_READS + 5)
  })

  it("caps the number of folders listed", async () => {
    const entries = Array.from({ length: MAX_FOLDERS + 1 }, (_, i) =>
      dir(`f${String(i).padStart(4, "0")}`)
    )
    const { list } = tree({ "": { entries, truncated: false } })
    const result = await listFolders(list)
    expect(result.folders).toHaveLength(MAX_FOLDERS)
    expect(result.folders[0]).toBe("f0000")
    expect(result.truncated).toBe(true)
  })
})
