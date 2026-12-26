import type { ImapFlow } from "imapflow"
import { BridgeError } from "./errors"
import { readRows } from "./rows"
import type { Row } from "./rows"

// Finds messages by Proton's own id in a mailbox that may hold a hundred thousand. IMAP has no
// cheap way to ask for it: a HEADER search opens every stored message, every time. So the index
// remembers what it has read. Under one UIDVALIDITY a UID names one message for good, which makes
// that safe; where a message is now is always read again before it is answered.

/** Messages whose headers one step of a scan reads. */
const SCAN = 250

type Known = {
  uidValidity: string
  /** The highest UID whose envelope was read. */
  top: number
  /** UIDs by the Message-ID in the envelope, which a sender chooses: a hint, never an answer. */
  byEnvelopeId: Map<string, number[]>
  /** UIDs by Proton's id, for the messages whose headers were read. */
  byId: Map<string, number>
  /** UIDs whose headers were not read yet, rising. */
  unscanned: number[]
}

export type SortIndex = {
  /** The messages among `ids` that are in the mailbox now. */
  find(
    client: ImapFlow,
    path: string,
    ids: readonly string[]
  ): Promise<Map<string, Row>>
  /** Keeps the envelope's Message-ID of these messages, so they are found fast elsewhere. */
  learn(rows: readonly Row[]): void
  clear(): void
}

const rising = (uids: Iterable<number>) =>
  [...new Set(uids)].sort((a, b) => a - b)

/** Runs `work` with the mailbox selected. */
export async function inside<T>(
  client: ImapFlow,
  path: string,
  readOnly: boolean,
  work: () => Promise<T>
): Promise<T> {
  const lock = await client.getMailboxLock(path, { readOnly })
  try {
    return await work()
  } finally {
    lock.release()
  }
}

export function createSortIndex(): SortIndex {
  const mailboxes = new Map<string, Known>()
  const envelopeIds = new Map<string, string>()

  function known(client: ImapFlow, path: string): Known {
    if (client.mailbox === false)
      throw new BridgeError("bridge_error", "Bridge opened no folder")
    const uidValidity = String(client.mailbox.uidValidity)
    const before = mailboxes.get(path)
    if (before?.uidValidity === uidValidity) return before
    const fresh: Known = {
      uidValidity,
      top: 0,
      byEnvelopeId: new Map(),
      byId: new Map(),
      unscanned: [],
    }
    mailboxes.set(path, fresh)
    return fresh
  }

  /** Reads the envelopes of what arrived since; Bridge answers these from its database. */
  async function extend(client: ImapFlow, mailbox: Known): Promise<void> {
    if (client.mailbox === false || client.mailbox.exists === 0) return
    const from = mailbox.top + 1
    if (client.mailbox.uidNext <= from) return
    const added: { uid: number; envelopeId: string }[] = []
    for await (const message of client.fetch(
      `${from}:*`,
      { uid: true, envelope: true },
      { uid: true }
    )) {
      // `n:*` always names the last message, also when its UID is below n.
      if (message.uid >= from && message.envelope !== undefined)
        added.push({
          uid: message.uid,
          envelopeId: message.envelope.messageId ?? "",
        })
    }
    for (const { uid, envelopeId } of added.sort((a, b) => a.uid - b.uid)) {
      mailbox.top = uid
      mailbox.unscanned.push(uid)
      const same = mailbox.byEnvelopeId.get(envelopeId)
      if (same === undefined) mailbox.byEnvelopeId.set(envelopeId, [uid])
      else same.push(uid)
    }
  }

  const learn: SortIndex["learn"] = (rows) => {
    for (const row of rows)
      if (row.id !== undefined) envelopeIds.set(row.id, row.envelopeId)
  }

  return {
    learn,

    find: async (client, path, ids) => {
      const found = new Map<string, Row>()
      if (ids.length === 0) return found
      await inside(client, path, true, async () => {
        const mailbox = known(client, path)
        await extend(client, mailbox)
        const left = new Set(ids)
        const look = async (uids: readonly number[]) => {
          const rows = await readRows(client, uids)
          learn(rows)
          for (const row of rows) {
            if (row.id === undefined) continue
            mailbox.byId.set(row.id, row.uid)
            if (left.delete(row.id)) found.set(row.id, row)
          }
        }
        await look(
          rising(
            ids.flatMap((id) => {
              const uid = mailbox.byId.get(id)
              const envelopeId = envelopeIds.get(id)
              return [
                ...(uid === undefined ? [] : [uid]),
                ...(envelopeId === undefined
                  ? []
                  : (mailbox.byEnvelopeId.get(envelopeId) ?? [])),
              ]
            })
          )
        )
        // A message never seen before has no Message-ID to go by. The newest first: what eido
        // moved here is at the end.
        while (
          mailbox.unscanned.length > 0 &&
          [...left].some((id) => !envelopeIds.has(id))
        ) {
          await look(mailbox.unscanned.slice(-SCAN))
          mailbox.unscanned.splice(-SCAN)
        }
      })
      return found
    },

    clear: () => {
      mailboxes.clear()
      envelopeIds.clear()
    },
  }
}
