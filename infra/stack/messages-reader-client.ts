// The owner's end of the Messages reader's socket (ADR 0017, decisions 2 and 14): one request per
// connection, a 4-byte big-endian length then UTF-8 JSON, the answer framed the same way. Doctor
// uses it for the `doctor` op, which the reader admits for the owner's uid. This file only moves
// bytes; what the answer means is doctor's.
import { connect } from "node:net"

/** The reader's reply frames carry counts for `doctor`; anything larger is not its answer. */
const MAX_REPLY_BYTES = 64 * 1024
const TIMEOUT_MS = 5_000

export type ReaderReply =
  /** The reader answered with a well-formed frame holding JSON: not yet checked against a schema. */
  | { kind: "reply"; body: unknown }
  /** No socket at the path: the agent never started, or was never installed. */
  | { kind: "absent" }
  /** A socket file with nothing listening, or a connection closed or timed out without an answer. */
  | { kind: "down"; detail: string }
  /** The socket refused this account (EACCES, EPERM). */
  | { kind: "denied" }
  /** Bytes came back that are not a frame of JSON. */
  | { kind: "malformed" }

/** The 4-byte big-endian length followed by the JSON text. */
export function encodeFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8")
  const head = Buffer.alloc(4)
  head.writeUInt32BE(body.length)
  return Buffer.concat([head, body])
}

/** Sends `{"op":"doctor"}` and reads the one framed reply. Never rejects. */
export function queryReaderDoctor(
  socketPath: string,
  timeoutMs: number = TIMEOUT_MS
): Promise<ReaderReply> {
  return new Promise<ReaderReply>((resolve) => {
    const chunks: Buffer[] = []
    let received = 0
    let settled = false
    const socket = connect(socketPath)
    const finish = (reply: ReaderReply) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(reply)
    }
    // The frame is complete once the declared length has arrived; a close before that is a failure.
    const frame = (): ReaderReply | undefined => {
      const all = Buffer.concat(chunks)
      if (all.length < 4) return undefined
      const length = all.readUInt32BE(0)
      if (length > MAX_REPLY_BYTES) return { kind: "malformed" }
      if (all.length < 4 + length) return undefined
      if (all.length > 4 + length) return { kind: "malformed" }
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(
          all.subarray(4, 4 + length)
        )
        return { kind: "reply", body: JSON.parse(text) as unknown }
      } catch {
        return { kind: "malformed" }
      }
    }
    socket.setTimeout(timeoutMs, () => {
      finish({ kind: "down", detail: "no answer" })
    })
    socket.once("connect", () => {
      socket.write(encodeFrame({ op: "doctor" }))
    })
    socket.on("data", (chunk: Buffer) => {
      received += chunk.length
      if (received > 4 + MAX_REPLY_BYTES) {
        finish({ kind: "malformed" })
        return
      }
      chunks.push(chunk)
      const done = frame()
      if (done !== undefined) finish(done)
    })
    socket.once("end", () => {
      finish(frame() ?? { kind: "down", detail: "closed without an answer" })
    })
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") finish({ kind: "absent" })
      else if (error.code === "EACCES" || error.code === "EPERM")
        finish({ kind: "denied" })
      else finish({ kind: "down", detail: error.code ?? "error" })
    })
  })
}
