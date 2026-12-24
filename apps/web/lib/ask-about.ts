import {
  addDocuments,
  createCollection,
  loadCollections,
  loadMembers,
  startThread,
  type Collection,
} from "@/lib/collections"

/** Core takes a collection name of at most this many characters. */
const MOST_NAME = 100
/** Core takes a chat title of at most this many characters. */
const MOST_TITLE = 200
/** Names tried before giving up; each one taken is another document, or an archived collection. */
const MOST_NAMES = 9

/** The address of one conversation in the chat. */
export function threadHref(id: string): string {
  return `/?${new URLSearchParams({ thread: id }).toString()}`
}

/** The nth name for a document called `name`: "Lease.pdf", then "Lease.pdf 2". */
function nthName(name: string, n: number): string {
  const end = n === 1 ? "" : ` ${String(n)}`
  return `${name.slice(0, MOST_NAME - end.length).trim()}${end}`
}

/** The collection of this name, when it holds this document and nothing else. */
async function alreadyFor(
  sha256: string,
  name: string,
  signal: AbortSignal
): Promise<Collection | null> {
  const collection = (await loadCollections(signal))?.find(
    (candidate) => candidate.name.toLowerCase() === name.toLowerCase()
  )
  if (collection === undefined || collection.documentCount > 1) return null
  const members = await loadMembers(collection.id, signal)
  return members?.every((member) => member.sha256 === sha256)
    ? collection
    : null
}

/**
 * Starts a chat about one document only, and gives its id, or null when it could not. Core binds a
 * chat to a collection, so the document gets one of its own the first time.
 */
export async function askAboutDocument(
  document: { sha256: string; name: string },
  signal: AbortSignal
): Promise<string | null> {
  for (let n = 1; n <= MOST_NAMES; n++) {
    const name = nthName(document.name, n)
    const made = await createCollection(name)
    if (made.status === "failed") return null
    const collection =
      made.status === "created"
        ? made.collection
        : await alreadyFor(document.sha256, name, signal)
    if (collection === null) continue
    // Core takes a repeat as no change, so an earlier try that stopped here is completed.
    if (!(await addDocuments(collection.id, [document.sha256]))) return null
    return startThread(collection.id, document.name.slice(0, MOST_TITLE))
  }
  return null
}
