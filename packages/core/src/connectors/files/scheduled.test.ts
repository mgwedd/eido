import { describe, expect, test } from "vitest"
import type { IndexedDocument } from "../../index/ingest"
import { openIndex } from "../../index/schema"
import { createScheduledFiles, FILES_SYNC_EVERY_MS } from "./scheduled"

const document = (sha256: string): IndexedDocument => ({
  sha256,
  source: "files",
  sourceRef: `ref-${sha256}`,
  mime: "text/plain",
  body: "Lorem ipsum",
})

function setup(folders: Record<string, string[]>) {
  const state = {
    at: 1_000_000,
    folders,
    unreadable: new Set<string>(),
    gateAway: false,
  }
  const reads: string[] = []
  const ended: string[] = []
  const passedOn: string[][] = []
  const logged: string[] = []
  const db = openIndex(":memory:")
  const tick = createScheduledFiles({
    db,
    files: {
      roots: () =>
        state.gateAway
          ? Promise.reject(new Error("gate away"))
          : Promise.resolve({
              roots: Object.keys(state.folders).map((id) => ({
                id,
                root: {
                  path: `/synthetic/${id}`,
                  dev: "1",
                  ino: "1",
                  trashDir: ".eido-trash",
                },
              })),
            }),
      sync: (id) => {
        reads.push(id)
        if (state.unreadable.has(id))
          return Promise.reject(new Error("synthetic-private-error"))
        return Promise.resolve({
          documents: (state.folders[id] ?? []).map(document),
          coverage: "complete",
          cursor: {
            partial: false,
            indexedFiles: 0,
            noteCount: 0,
            skippedCount: 0,
          },
        })
      },
    },
    onIngested: (documents) =>
      passedOn.push(documents.map(({ sha256 }) => sha256)),
    log: (event, fields) => logged.push(`${event} ${JSON.stringify(fields)}`),
    syncStatus: {
      synced: (name) => ended.push(`${name} synced`),
      failed: (name) => ended.push(`${name} failed`),
      idle: (name) => ended.push(`${name} idle`),
    },
    now: () => state.at,
  })
  return { db, state, reads, passedOn, logged, ended, tick }
}

describe("scheduled local file reads", () => {
  test("a folder is read at the first tick and then every half hour", async () => {
    const { state, reads, tick } = setup({ notes: ["a"] })
    await tick()
    state.at += FILES_SYNC_EVERY_MS - 1
    await tick()
    expect(reads).toEqual(["notes"])
    state.at += 1
    await tick()
    expect(reads).toEqual(["notes", "notes"])
  })

  test("a newly approved folder is read at the next tick, and the others wait", async () => {
    const { state, reads, tick } = setup({ notes: ["a"] })
    await tick()
    state.folders = { notes: ["a"], papers: ["b"] }
    state.at += 60_000
    await tick()
    expect(reads).toEqual(["notes", "papers"])
  })

  test("only new and changed documents are passed on again", async () => {
    const { state, passedOn, tick } = setup({ notes: ["a", "b"] })
    await tick()
    state.at += FILES_SYNC_EVERY_MS
    await tick()
    expect(passedOn).toEqual([["a", "b"]])
    state.folders = { notes: ["a", "b-edited"] }
    state.at += FILES_SYNC_EVERY_MS
    await tick()
    expect(passedOn).toEqual([["a", "b"], ["b-edited"]])
  })

  test("a folder that cannot be read stops no other and logs no error text", async () => {
    const { state, passedOn, logged, tick } = setup({ gone: [], notes: ["a"] })
    state.unreadable.add("gone")
    await tick()
    expect(passedOn).toEqual([["a"]])
    expect(logged).toEqual(['files_sync_failed {"reason":"files_unavailable"}'])
  })

  test("a folder that failed is tried after a minute, then five, then every half hour", async () => {
    const { state, reads, passedOn, tick } = setup({ notes: ["a"] })
    const start = state.at
    const readMinutes = async (minutes: number) => {
      const read: number[] = []
      for (let minute = 0; minute < minutes; minute++) {
        const before = reads.length
        await tick()
        if (reads.length > before) read.push((state.at - start) / 60_000)
        state.at += 60_000
      }
      return read
    }
    state.unreadable.add("notes")
    expect(await readMinutes(40)).toEqual([0, 1, 6, 36])
    expect(passedOn).toEqual([])

    // A read that works starts the count again.
    state.unreadable.clear()
    expect(await readMinutes(30)).toEqual([66])
    state.unreadable.add("notes")
    expect(await readMinutes(35)).toEqual([96, 97, 102])
    expect(passedOn).toEqual([["a"]])
  })

  test("after the gate was away the folders are read at the next tick", async () => {
    const { state, reads, tick } = setup({ notes: ["a"] })
    state.gateAway = true
    await tick()
    expect(reads).toEqual([])
    state.gateAway = false
    await tick()
    expect(reads).toEqual(["notes"])
  })

  test("tells how each round went: nothing picked, read, or one folder still failing", async () => {
    const { state, ended, tick } = setup({})
    await tick()
    expect(ended.splice(0)).toEqual(["files idle"])
    state.folders = { notes: ["a"], papers: ["b"] }
    await tick()
    expect(ended.splice(0)).toEqual(["files synced"])
    // Nothing was due, so there is nothing to tell.
    await tick()
    expect(ended).toEqual([])
    state.at += FILES_SYNC_EVERY_MS
    state.unreadable.add("papers")
    await tick()
    expect(ended.splice(0)).toEqual(["files failed"])
    state.gateAway = true
    await tick()
    expect(ended.splice(0)).toEqual(["files failed"])
  })

  test("a tick during a read joins it", async () => {
    const { reads, tick } = setup({ notes: ["a"] })
    await Promise.all([tick(), tick()])
    expect(reads).toEqual(["notes"])
  })
})
