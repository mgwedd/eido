import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { Logger } from "@eido/schemas"
import { TURN_IN_USE_SQL, leaveOutTurns } from "../conversation/left-out"
import type { ConversationStore } from "../conversation/store"
import { writeQueueFor } from "../db/write-queue"
import { repeatedIn } from "./repeats"
import { MEMORY_LIMIT, memoryText, sameWords, suggestsRule } from "./text"
import type { Memory, MemorySaved, MemoryStore } from "./types"

export interface MemoryStoreDeps {
  /** The data plane database (`eido-data.db`), at the current ledger schema. */
  db: DatabaseSync
  /**
   * Whose search index lets go of the turns a forgotten memory leaves out. Without it the index is
   * put right when the conversation store next opens.
   */
  conversations?: Pick<ConversationStore, "dropLeftOut">
  /**
   * Runs after a memory was saved, changed or deleted, before the caller hears of it: what was
   * prepared with the old ones is put right here.
   */
  onChange?: () => Promise<void>
  now?: () => Date
  log?: Logger
}

const COLUMNS = "id, text, origin, saved_at, changed_at"

function toMemory(row: Record<string, unknown>): Memory {
  const text = String(row["text"])
  const changedAt = row["changed_at"]
  return {
    id: String(row["id"]),
    text,
    // The column's CHECK allows these two only.
    origin: row["origin"] === "chat" ? "chat" : "list",
    savedAt: String(row["saved_at"]),
    ...(typeof changedAt === "string" ? { changedAt } : {}),
    suggestsRule: suggestsRule(text),
  }
}

/**
 * Runs `work` in one transaction with `secure_delete` on, so the bytes of whatever it deletes or
 * overwrites are zeroed in the file and a forgotten memory cannot be read out of its free space. It
 * is on for saving too: the table's pages split as it grows, and a split leaves a copy behind that
 * a later delete would not know of. The setting is the connection's, so it is put back for the
 * other stores, whose large deletes would pay for it. Nothing else runs on the connection meanwhile,
 * since all of this is synchronous.
 */
function transaction<T>(db: DatabaseSync, work: () => T): Promise<T> {
  return writeQueueFor(db).run(() => {
    const before = Number(
      db.prepare("PRAGMA secure_delete").get()?.["secure_delete"] ?? 0
    )
    db.exec("PRAGMA secure_delete = ON")
    try {
      db.exec("BEGIN IMMEDIATE")
      try {
        const result = work()
        db.exec("COMMIT")
        return result
      } catch (error) {
        // A failed COMMIT may already have ended the transaction.
        if (db.isTransaction) db.exec("ROLLBACK")
        throw error
      }
    } finally {
      db.exec(`PRAGMA secure_delete = ${String(before)}`)
    }
  })
}

/** The owner's memories (ADR 0026), and everything that goes with one when it goes. */
export function createMemoryStore(deps: MemoryStoreDeps): MemoryStore {
  const { db } = deps
  const now = (): string => (deps.now?.() ?? new Date()).toISOString()

  const get = (id: string): Memory | undefined => {
    const row = db
      .prepare(`SELECT ${COLUMNS} FROM memories WHERE id = ?`)
      .get(id)
    return row === undefined ? undefined : toMemory(row)
  }

  /** The memory, when it still says `was`. */
  const getAs = (id: string, was?: string): Memory | undefined => {
    const memory = get(id)
    return was === undefined || memory?.text === was ? memory : undefined
  }

  // Two memories saved in the same moment keep the order they came in.
  const list = (): Memory[] =>
    db
      .prepare(
        `SELECT ${COLUMNS} FROM memories ORDER BY saved_at DESC, rowid DESC`
      )
      .all()
      .map(toMemory)

  const link = (id: string, turn: string | undefined): void => {
    if (turn === undefined) return
    db.prepare(
      "INSERT OR IGNORE INTO memory_turns (memory_id, turn_id) VALUES (?, ?)"
    ).run(id, turn)
  }

  /**
   * The turns still in use that hold a memory's words, each with the answer it got: nothing links
   * them when the words were said before they were kept, or in a question that saved nothing.
   */
  function turnsThatRepeat(memory: Memory, except?: string): string[] {
    const repeated = repeatedIn([memory])
    const turns = db
      .prepare(
        `SELECT id, conversation_id, role, text FROM conversation_turns WHERE ${TURN_IN_USE_SQL} ORDER BY conversation_id, seq`
      )
      .all()
    return turns.flatMap((turn, at) => {
      if (turn["id"] === except || repeated(String(turn["text"])).length === 0)
        return []
      const next = turns[at + 1]
      const answered =
        turn["role"] === "user" &&
        next?.["role"] === "assistant" &&
        next["conversation_id"] === turn["conversation_id"]
      return [turn, ...(answered ? [next] : [])].map(({ id }) => String(id))
    })
  }

  /**
   * Everything made with the memory as it was, but for the turn that changes it. Runs inside the
   * transaction that deletes or changes it. A turn made with two memories goes with either.
   */
  function forgetUses(id: string, except?: string): void {
    const memory = get(id)
    const linked = db
      .prepare("SELECT turn_id FROM memory_turns WHERE memory_id = ?")
      .all(id)
      .map((row) => String(row["turn_id"]))
    db.prepare("DELETE FROM memory_turns WHERE memory_id = ?").run(id)
    leaveOutTurns(db, [
      ...linked.filter((turn) => turn !== except),
      ...(memory === undefined ? [] : turnsThatRepeat(memory, except)),
    ])
    // What a model made of it for the access rules. The key is `unitKey`'s, and the topics and
    // summaries go with the row.
    db.prepare("DELETE FROM access_items WHERE item = ?").run(`memories:${id}`)
  }

  /**
   * Runs what follows a commit. A failure is logged and not thrown: the change stands, and a caller
   * that heard of an error would say that it does not.
   */
  async function afterwards(
    step: string,
    work: () => void | Promise<void>
  ): Promise<void> {
    try {
      await work()
    } catch {
      deps.log?.("memory_follow_up_failed", { step })
    }
  }

  /**
   * After the commit: the search index is a file of its own, and in WAL mode the old page stays in
   * the log until a checkpoint cuts it. In the default journal mode the checkpoint does nothing.
   * What fails here is made good later: the index when the conversation store next opens, the log
   * at the next checkpoint.
   */
  async function forgotten(): Promise<void> {
    await afterwards("checkpoint", () =>
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    )
    await afterwards("search_index", () => deps.conversations?.dropLeftOut())
  }

  const changed = (): Promise<void> =>
    afterwards("on_change", () => deps.onChange?.())

  return {
    list,

    async save(text, from) {
      const checked = memoryText(text)
      if (!checked.ok) return checked
      const saved = await transaction(db, (): MemorySaved => {
        const all = list()
        const same = sameWords(checked.text)
        const known = all.find((memory) => sameWords(memory.text) === same)
        if (known !== undefined) {
          link(known.id, from.turn)
          return { ok: true, memory: known, known: true }
        }
        if (all.length >= MEMORY_LIMIT) return { ok: false, reason: "full" }
        const memory: Memory = {
          id: randomUUID(),
          text: checked.text,
          origin: from.origin,
          savedAt: now(),
          suggestsRule: suggestsRule(checked.text),
        }
        db.prepare(
          "INSERT INTO memories (id, text, origin, saved_at) VALUES (?, ?, ?, ?)"
        ).run(memory.id, memory.text, memory.origin, memory.savedAt)
        link(memory.id, from.turn)
        return { ok: true, memory }
      })
      if (saved.ok && saved.known !== true) await changed()
      return saved
    },

    async change(id, text, from) {
      const checked = memoryText(text)
      const saved = await transaction(db, (): MemorySaved | undefined => {
        const old = getAs(id, from?.was)
        if (old === undefined) return undefined
        if (!checked.ok) return checked
        // To the letter: a corrected capital is a change the owner wants to see.
        if (old.text === checked.text) {
          link(id, from?.turn)
          return { ok: true, memory: old, known: true }
        }
        const changedAt = now()
        forgetUses(id, from?.turn)
        db.prepare(
          "UPDATE memories SET text = ?, changed_at = ? WHERE id = ?"
        ).run(checked.text, changedAt, id)
        link(id, from?.turn)
        return {
          ok: true,
          memory: {
            ...old,
            text: checked.text,
            changedAt,
            suggestsRule: suggestsRule(checked.text),
          },
          before: old.text,
        }
      })
      if (saved?.ok === true && saved.known !== true) {
        await forgotten()
        await changed()
      }
      return saved
    },

    async remove(id, was) {
      const removed = await transaction(db, () => {
        if (getAs(id, was) === undefined) return false
        forgetUses(id)
        db.prepare("DELETE FROM memories WHERE id = ?").run(id)
        return true
      })
      if (removed) {
        await forgotten()
        await changed()
      }
      return removed
    },

    async used(turn, memories) {
      if (memories.length === 0) return
      const late = await transaction(db, () => {
        let stale = false
        for (const each of memories) {
          const [id, text] =
            typeof each === "string" ? [each, undefined] : [each.id, each.text]
          const memory = get(id)
          if (memory === undefined || (text ?? memory.text) !== memory.text)
            stale = true
          else link(id, turn)
        }
        if (stale) leaveOutTurns(db, [turn])
        return stale
      })
      if (late) await forgotten()
    },

    usedBy(turns) {
      return db
        .prepare(
          "SELECT DISTINCT memory_id FROM memory_turns WHERE turn_id IN (SELECT value FROM json_each(?)) ORDER BY memory_id"
        )
        .all(JSON.stringify(turns))
        .map((row) => String(row["memory_id"]))
    },
  }
}
