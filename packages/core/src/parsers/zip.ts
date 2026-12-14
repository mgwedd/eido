import { crc32, inflateRawSync } from "node:zlib"
import { ParseFailed } from "./types"

// A ZIP reader for Office Open XML packages, on Node's own zlib: no dependency. It reads the
// central directory, checks every entry against zip-bomb limits before anything is inflated,
// and inflates one named entry at a time, never past the size the directory declares. An entry
// that is itself an archive is never opened: archives nest at most one deep. ZIP64, encryption,
// split archives and compression other than stored or deflate are refused.

export type ZipLimits = {
  /** Most entries in the central directory. */
  entries: number
  /** Largest declared uncompressed size of one entry. */
  entryBytes: number
  /** Largest sum of the declared uncompressed sizes of every entry. */
  totalBytes: number
  /** Most bytes inflated across every entry read from one archive. */
  readBytes: number
  /** Highest uncompressed-to-compressed ratio of an entry larger than `ratioFloorBytes`. */
  ratio: number
  /** Entries up to this size are not ratio-checked: small XML compresses very well. */
  ratioFloorBytes: number
}

const MIB = 1024 * 1024

export const ZIP_LIMITS: Readonly<ZipLimits> = {
  entries: 10_000,
  entryBytes: 64 * MIB,
  totalBytes: 512 * MIB,
  readBytes: 64 * MIB,
  ratio: 200,
  ratioFloorBytes: MIB,
}

export type ZipArchive = {
  /** The entry names, in central-directory order. */
  readonly names: readonly string[]
  has: (name: string) => boolean
  /** The inflated bytes of one entry; throws `ParseFailed` for a missing, damaged or oversize one. */
  read: (name: string) => Uint8Array
}

type Entry = {
  flags: number
  method: number
  crc: number
  compressed: number
  size: number
  localOffset: number
}

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const EOCD_BYTES = 22
const CENTRAL_BYTES = 46
const LOCAL_BYTES = 30
const MAX_COMMENT = 0xffff
const STORED = 0
const DEFLATE = 8
const FLAG_ENCRYPTED = 0x1

/** The magic numbers of the archive formats an entry must not be. */
const ARCHIVE_MAGIC: ReadonlyArray<readonly number[]> = [
  [0x50, 0x4b, 0x03, 0x04], // zip
  [0x50, 0x4b, 0x05, 0x06], // empty zip
  [0x1f, 0x8b], // gzip
  [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], // 7z
  [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07], // rar
]

function isArchive(bytes: Uint8Array): boolean {
  return ARCHIVE_MAGIC.some((magic) =>
    magic.every((byte, index) => bytes[index] === byte)
  )
}

function malformed(detail: string): never {
  throw new ParseFailed("malformed", detail)
}

function findEndRecord(view: DataView): number {
  const last = view.byteLength - EOCD_BYTES
  const first = Math.max(0, last - MAX_COMMENT)
  for (let at = last; at >= first; at -= 1) {
    if (view.getUint32(at, true) === EOCD_SIGNATURE) return at
  }
  return malformed("the archive has no end-of-central-directory record")
}

function bytesOf(n: number): string {
  return `${String(n)} bytes`
}

/** Reads the central directory of `raw` and checks it against `limits`; inflates nothing. */
export function openZip(
  raw: Uint8Array,
  limits: Readonly<ZipLimits> = ZIP_LIMITS
): ZipArchive {
  if (raw.length < EOCD_BYTES) malformed("the archive is truncated")
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const end = findEndRecord(view)
  const disk = view.getUint16(end + 4, true)
  const directoryDisk = view.getUint16(end + 6, true)
  const onDisk = view.getUint16(end + 8, true)
  const count = view.getUint16(end + 10, true)
  const directoryBytes = view.getUint32(end + 12, true)
  const directoryOffset = view.getUint32(end + 16, true)
  if (count === 0xffff || directoryOffset === 0xffffffff) {
    throw new ParseFailed("unsupported", "ZIP64 archives are not read")
  }
  if (disk !== 0 || directoryDisk !== 0 || onDisk !== count) {
    throw new ParseFailed("unsupported", "split archives are not read")
  }
  if (count > limits.entries) {
    throw new ParseFailed(
      "oversize",
      `${String(count)} archive entries, more than ${String(limits.entries)}`
    )
  }
  if (directoryOffset + directoryBytes > end) {
    malformed("the central directory runs past the end of the archive")
  }

  const names = new TextDecoder("utf-8")
  const entries = new Map<string, Entry>()
  let total = 0
  let at = directoryOffset
  for (let index = 0; index < count; index += 1) {
    if (
      at + CENTRAL_BYTES > end ||
      view.getUint32(at, true) !== CENTRAL_SIGNATURE
    ) {
      malformed(`central directory entry ${String(index + 1)} is damaged`)
    }
    const nameLength = view.getUint16(at + 28, true)
    const next =
      at +
      CENTRAL_BYTES +
      nameLength +
      view.getUint16(at + 30, true) +
      view.getUint16(at + 32, true)
    if (next > end) malformed("the central directory is truncated")
    const name = names.decode(
      raw.subarray(at + CENTRAL_BYTES, at + CENTRAL_BYTES + nameLength)
    )
    const entry: Entry = {
      flags: view.getUint16(at + 8, true),
      method: view.getUint16(at + 10, true),
      crc: view.getUint32(at + 16, true),
      compressed: view.getUint32(at + 20, true),
      size: view.getUint32(at + 24, true),
      localOffset: view.getUint32(at + 42, true),
    }
    at = next
    if (
      entry.compressed === 0xffffffff ||
      entry.size === 0xffffffff ||
      entry.localOffset === 0xffffffff
    ) {
      throw new ParseFailed("unsupported", "ZIP64 archives are not read")
    }
    if ((entry.flags & FLAG_ENCRYPTED) !== 0) {
      throw new ParseFailed("unsupported", `entry ${name} is encrypted`)
    }
    if (entries.has(name)) malformed(`entry ${name} appears twice`)
    if (entry.size > limits.entryBytes) {
      throw new ParseFailed(
        "oversize",
        `entry ${name} expands to ${bytesOf(entry.size)}, more than ${bytesOf(limits.entryBytes)}`
      )
    }
    if (
      entry.size > limits.ratioFloorBytes &&
      entry.size > entry.compressed * limits.ratio
    ) {
      throw new ParseFailed(
        "oversize",
        `entry ${name} expands more than ${String(limits.ratio)} times (a zip bomb)`
      )
    }
    total += entry.size
    if (total > limits.totalBytes) {
      throw new ParseFailed(
        "oversize",
        `the archive expands to more than ${bytesOf(limits.totalBytes)} (a zip bomb)`
      )
    }
    entries.set(name, entry)
  }

  let inflated = 0
  const read = (name: string): Uint8Array => {
    const entry = entries.get(name)
    if (entry === undefined) malformed(`the archive has no entry ${name}`)
    const local = entry.localOffset
    if (
      local + LOCAL_BYTES > directoryOffset ||
      view.getUint32(local, true) !== LOCAL_SIGNATURE
    ) {
      malformed(`the local header of ${name} is damaged`)
    }
    const start =
      local +
      LOCAL_BYTES +
      view.getUint16(local + 26, true) +
      view.getUint16(local + 28, true)
    if (start + entry.compressed > directoryOffset) {
      malformed(`the data of ${name} runs past the central directory`)
    }
    if (inflated + entry.size > limits.readBytes) {
      throw new ParseFailed(
        "oversize",
        `reading ${name} passes ${bytesOf(limits.readBytes)} inflated`
      )
    }
    const data = raw.subarray(start, start + entry.compressed)
    let out: Uint8Array
    if (entry.method === STORED) {
      out = data
    } else if (entry.method === DEFLATE) {
      try {
        // Inflating stops at the declared size, so an entry that lies about its size ends there.
        out = inflateRawSync(data, { maxOutputLength: Math.max(entry.size, 1) })
      } catch (error) {
        if (error instanceof RangeError) {
          throw new ParseFailed(
            "oversize",
            `entry ${name} expands past its declared ${bytesOf(entry.size)} (a zip bomb)`
          )
        }
        return malformed(`entry ${name} does not inflate`)
      }
    } else {
      throw new ParseFailed(
        "unsupported",
        `entry ${name} uses compression method ${String(entry.method)}`
      )
    }
    if (out.length !== entry.size) {
      malformed(`entry ${name} does not match its declared size`)
    }
    if (crc32(out) >>> 0 !== entry.crc) {
      malformed(`entry ${name} fails its checksum`)
    }
    inflated += out.length
    if (isArchive(out)) {
      throw new ParseFailed(
        "unsupported",
        `entry ${name} is a nested archive, which is not opened`
      )
    }
    return out
  }

  return {
    names: [...entries.keys()],
    has: (name) => entries.has(name),
    read,
  }
}
