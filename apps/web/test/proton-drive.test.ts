import { describe, expect, test } from "vitest"
import type { ProtonDriveFile } from "@eido/schemas"
import { folderId, listingLine, parseLink, treeOf } from "../lib/proton-drive"

const file = (name: string, ...path: string[]): ProtonDriveFile => ({
  id: `v~${path.join("-")}-${name.replace(/\W/g, "")}`,
  revision: "v~1~1",
  name,
  path,
  mediaType: "",
  size: 1,
  modifiedAt: "2026-12-01T10:00:00.000Z",
})

describe("parseLink", () => {
  test("splits a share link into its public and secret halves", () => {
    expect(
      parseLink("  https://drive.proton.me/urls/ABC123#Secret-Part_1 \n")
    ).toEqual({ token: "ABC123", key: "Secret-Part_1" })
  })

  test.each([
    "https://drive.proton.me/urls/ABC123",
    "https://drive.proton.me.example.invalid/urls/ABC123#secret",
    "http://drive.proton.me/urls/ABC123#secret",
    "https://drive.proton.me/u/0/ABC123#secret",
    "hunter2",
    "",
  ])("takes nothing else: %s", (text) => {
    expect(parseLink(text)).toBeUndefined()
  })
})

test("a folder's id comes from its name and is its own", () => {
  const taken = [
    { id: "trips", name: "Trips", token: "AAAA" },
    { id: "trips-2", name: "Trips", token: "BBBB" },
  ]
  expect(folderId("Café & Travel!", [])).toBe("cafe-travel")
  expect(folderId("Trips", taken)).toBe("trips-3")
  expect(folderId("旅行", [])).toBe("folder")
  expect(folderId("x".repeat(100), [])).toHaveLength(28)
})

test("the tree nests folders and sorts each level by name", () => {
  const tree = treeOf([
    file("b.txt"),
    file("plan.md", "Trips", "Japan"),
    file("a.txt"),
    file("list.md", "Trips"),
    file("x.md", "Home"),
  ])
  expect(tree.files.map(({ name }) => name)).toEqual(["a.txt", "b.txt"])
  expect(tree.folders.map(({ name }) => name)).toEqual(["Home", "Trips"])
  expect(tree.folders[1]?.tree.files[0]?.name).toBe("list.md")
  expect(tree.folders[1]?.tree.folders[0]?.tree.files[0]?.name).toBe("plan.md")
})

test("the line above the tree says what is missing from it", () => {
  const one = { files: [file("a")], unreadable: 0, truncated: false }
  expect(listingLine(one)).toBe("1 file.")
  expect(listingLine({ ...one, files: [], unreadable: 2 })).toBe(
    "0 files. 2 more could not be read."
  )
  expect(listingLine({ ...one, truncated: true })).toBe(
    "Only the first 1 file. The folder holds more than eido reads."
  )
})
