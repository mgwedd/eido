import {
  AbortError,
  ConnectionError,
  MemoryCache,
  NodeType,
  ProtonDriveClient,
  RateLimitedError,
  ServerError,
  type CachedCryptoMaterial,
  type MaybeMissingNode,
  type NodeEntity,
  type OpenPGPCrypto,
  type ProtonDriveAccount,
} from "@protontech/drive-sdk"
import { openPgpReader } from "@protontech/crypto/reader"
import { computeKeyPassword, getSrp } from "@protontech/crypto/srp"
import { ReaderError, type ReaderFailure } from "./errors.ts"
import { createHttpClient, type Allowance } from "./http.ts"

// One Proton Drive folder, opened through its view-only share link. The link carries the key, so
// no Proton account is signed in: Proton lets this session see that folder and nothing else, and
// there is no account key here that could open more. What can be read is narrowed once more: only
// a file that this reader's own walk down from the shared folder has met.

/** The most items one walk visits, and how deep it goes. */
const MAX_ITEMS = 2000
const MAX_DEPTH = 20
const MAX_NAME = 1024
/** Requests, retries included: opening takes three, a folder in a walk two, a file about eight. */
const OPEN_REQUESTS = 20
const READ_REQUESTS = 60
/** The largest file handed over, the same as for a folder on the Mac. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024
/** A listing of names and dates, not of content. */
export type ListedFile = {
  id: string
  /** Changes when the file's content does. */
  revision: string
  name: string
  /** The names of the folders above it, from the shared folder down. */
  path: string[]
  mediaType: string
  size: number
  modifiedAt: string
}
export type Listing = {
  files: ListedFile[]
  /** Items passed over because their name or place could not be read. */
  unreadable: number
  /** The folder holds more than one walk visits. */
  truncated: boolean
}
export type FolderReader = {
  name: string
  list: () => Promise<Listing>
  read: (id: string) => Promise<Uint8Array<ArrayBuffer>>
}

const LINK = /^https:\/\/drive\.proton\.me\/urls\/[A-Za-z0-9]+#[A-Za-z0-9_-]+$/

const refuse = () => Promise.reject(new ReaderError("not_a_read"))
const nothing = () => undefined

/**
 * When a file last changed, as whoever uploaded it says, or else when Proton got it: a claimed date
 * can be none at all, or one outside the years 0 to 9999 that a listing can hold.
 */
function modifiedAt(revision: {
  claimedModificationTime?: Date
  creationTime: Date
}): string {
  const claimed = revision.claimedModificationTime
  const year = claimed?.getUTCFullYear() ?? NaN
  return (
    claimed !== undefined && year >= 0 && year <= 9999
      ? claimed
      : revision.creationTime
  ).toISOString()
}

/** No account is signed in, so there are no addresses, and no other person's key is looked up. */
export const NO_ACCOUNT: ProtonDriveAccount = {
  getOwnPrimaryAddress: refuse,
  getOwnAddresses: refuse,
  getOwnAddress: refuse,
  hasProtonAccount: () => Promise.resolve(false),
  getPublicKeys: () => Promise.resolve([]),
}

const SILENT = {
  getLogger: () => ({
    debug: nothing,
    info: nothing,
    warn: nothing,
    error: nothing,
  }),
  recordMetric: nothing,
}

/** An error and everything it says caused it; the SDK gathers a batch's failures in one list. */
function* causes(error: unknown): Generator<unknown> {
  const list = Array.isArray(error) ? (error as unknown[]) : [error]
  for (const one of list) {
    yield one
    if (one instanceof Error && one.cause !== undefined)
      yield* causes(one.cause)
  }
}

/** The word for one error, when it is about reaching Proton and not about what an item holds. */
function outage(
  error: unknown,
  refused?: ReaderFailure
): ReaderFailure | undefined {
  if (error instanceof ReaderError) return error.code
  if (error instanceof RateLimitedError) return "rate_limited"
  // A refusal the server gives a reason for is a ServerError too, with its status.
  if (error instanceof ServerError)
    return error.statusCode !== undefined && error.statusCode < 500
      ? refused
      : "unreachable"
  if (
    error instanceof ConnectionError ||
    error instanceof AbortError ||
    error instanceof TypeError ||
    (error instanceof Error && error.name === "TimeoutError")
  )
    return "unreachable"
  return undefined
}

/** The word for what the SDK threw; `otherwise` is what an unknown failure means at that point. */
function reason(error: unknown, otherwise: ReaderFailure): ReaderError {
  const all = [...causes(error)]
  // A refusal made in this process says most, so it is looked for first.
  const own = all.find((cause) => cause instanceof ReaderError)
  if (own !== undefined) return own
  for (const cause of all) {
    const code = outage(cause, otherwise)
    if (code !== undefined) return new ReaderError(code)
  }
  return new ReaderError(otherwise)
}

const isNode = (node: MaybeMissingNode | undefined): node is NodeEntity =>
  node !== undefined && "uid" in node

export async function openFolder(
  link: { url: string; password?: string },
  options: { fetch?: typeof fetch; maxItems?: number } = {}
): Promise<FolderReader> {
  if (!LINK.test(link.url)) throw new ReaderError("bad_link")
  const maxItems = options.maxItems ?? MAX_ITEMS
  const allowance: Allowance = { left: OPEN_REQUESTS }
  const client = new ProtonDriveClient({
    httpClient: createHttpClient(allowance, options.fetch),
    entitiesCache: new MemoryCache<string>(),
    cryptoCache: new MemoryCache<CachedCryptoMaterial>(),
    account: NO_ACCOUNT,
    // Its writing half throws `ReadOnlyCryptoError`; the declared types are the whole module's.
    openPGPCryptoModule: openPgpReader satisfies OpenPGPCrypto,
    srpModule: {
      getSrp,
      computeKeyPassword,
      getSrpVerifier: refuse,
      generateKeySalt: () => {
        throw new ReaderError("not_a_read")
      },
    },
    telemetry: SILENT,
  })

  let folder: Awaited<ReturnType<typeof client.experimental.authURLAccess>>
  let root: NodeEntity
  try {
    const info = await client.experimental.getURLAccessInfo(link.url)
    if (info.isLegacy) throw new ReaderError("not_a_folder")
    folder = await client.experimental.authURLAccess(
      link.url,
      link.password,
      true
    )
    root = await folder.getRootNode()
  } catch (error) {
    throw reason(error, "link_refused")
  }
  if (root.type !== NodeType.Folder) throw new ReaderError("not_a_folder")
  if (!root.name.ok) throw new ReaderError("unreadable")

  /** The files the last walk met, with the size Proton gave for each. */
  let met = new Map<string, number>()

  /**
   * The items, with a gap for each that could not be read. The SDK hands over the ones it could
   * decrypt and then throws for the rest, and one broken item must not hide a whole folder.
   */
  async function load(
    ids: string[]
  ): Promise<(MaybeMissingNode | undefined)[]> {
    const nodes: (MaybeMissingNode | undefined)[] = []
    try {
      for await (const node of folder.iterateNodes(ids)) nodes.push(node)
    } catch (error) {
      if ([...causes(error)].some((cause) => outage(cause, "unreadable")))
        throw error
      while (nodes.length < ids.length) nodes.push(undefined)
    }
    return nodes
  }

  async function walk(): Promise<Listing> {
    const files: ListedFile[] = []
    const found = new Map<string, number>()
    const seen = new Set([root.uid])
    let unreadable = 0
    let truncated = false
    let level: { uid: string; path: string[] }[] = [{ uid: root.uid, path: [] }]
    for (let depth = 0; level.length > 0; depth += 1) {
      if (depth >= MAX_DEPTH) {
        truncated = true
        break
      }
      const next: typeof level = []
      for (const { uid: parent, path } of level) {
        const children: string[] = []
        for await (const uid of folder.iterateFolderChildrenNodeUids(parent)) {
          if (seen.has(uid)) continue
          if (seen.size > maxItems) {
            truncated = true
            break
          }
          seen.add(uid)
          children.push(uid)
        }
        if (children.length === 0) continue
        for (const node of await load(children)) {
          // An item that says it lives somewhere else is not part of this folder.
          if (
            !isNode(node) ||
            node.parentUid !== parent ||
            !node.name.ok ||
            node.name.value === "" ||
            node.name.value.length > MAX_NAME
          ) {
            unreadable += 1
            continue
          }
          if (node.trashTime !== undefined) continue
          if (node.type === NodeType.Folder) {
            next.push({ uid: node.uid, path: [...path, node.name.value] })
            continue
          }
          const revision = node.activeRevision
          if (node.type !== NodeType.File || revision === undefined) {
            unreadable += 1
            continue
          }
          const size = revision.claimedSize ?? revision.storageSize
          found.set(node.uid, Math.max(size, revision.storageSize))
          files.push({
            id: node.uid,
            revision: revision.uid,
            name: node.name.value,
            path,
            mediaType: (node.mediaType ?? "").slice(0, 255),
            size,
            modifiedAt: modifiedAt(revision),
          })
        }
      }
      level = next
    }
    met = found
    return { files, unreadable, truncated }
  }

  async function download(id: string): Promise<Uint8Array<ArrayBuffer>> {
    const stop = new AbortController()
    const chunks: Uint8Array[] = []
    let size = 0
    const downloader = await folder.getFileDownloader(id, stop.signal)
    const controller = downloader.downloadToStream(
      new WritableStream<Uint8Array>({
        write(chunk) {
          size += chunk.length
          if (size > MAX_FILE_BYTES) {
            stop.abort()
            throw new ReaderError("too_large")
          }
          chunks.push(chunk)
        },
      })
    )
    try {
      await controller.completion()
    } catch (error) {
      if (size > MAX_FILE_BYTES) throw new ReaderError("too_large")
      // The blocks all arrived and matched their hashes. Only the author could not be checked,
      // which takes the author's key, and a share link does not come with it.
      if (!controller.isDownloadCompleteWithSignatureIssues()) throw error
    }
    return new Uint8Array(Buffer.concat(chunks))
  }

  return {
    name: root.name.value,
    list: async () => {
      allowance.left = OPEN_REQUESTS + maxItems * 3
      try {
        return await walk()
      } catch (error) {
        throw reason(error, "unreadable")
      }
    },
    read: async (id) => {
      const size = met.get(id)
      if (size === undefined) throw new ReaderError("not_listed")
      // Encryption adds a little to each 4 MiB block, never a tenth.
      if (size > MAX_FILE_BYTES * 1.1) throw new ReaderError("too_large")
      allowance.left = READ_REQUESTS
      try {
        return await download(id)
      } catch (error) {
        throw reason(error, "unreadable")
      }
    },
  }
}
