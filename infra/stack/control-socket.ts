// What the terminal asks the running gate over its control socket, which only the owner's account
// can open: what the gate and core know about themselves (the doctor), and the first phone's code
// (the setup). The gate may be down, older or stuck, so no answer is an ordinary answer here.
import { request } from "node:http"

import {
  validateGateEnrolmentCode,
  validateSetupFacts,
  type Fact,
  type GateEnrolmentCode,
} from "@eido/schemas"

const LIMIT_MS = 5_000
const MAX_BYTES = 256 * 1024

/** The JSON the gate answers with `status`, or undefined for anything else. */
function ask(
  socketPath: string,
  method: "GET" | "POST",
  path: string,
  status: number,
  limitMs: number
): Promise<unknown> {
  return new Promise((resolve) => {
    const none = () => resolve(undefined)
    const asked = request(
      { socketPath, path, method, signal: AbortSignal.timeout(limitMs) },
      (response) => {
        const chunks: Buffer[] = []
        let size = 0
        response.on("error", none)
        response.on("data", (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_BYTES) response.destroy(new Error("too much"))
          else chunks.push(chunk)
        })
        response.on("end", () => {
          if (response.statusCode !== status) return none()
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")))
          } catch {
            none()
          }
        })
      }
    )
    asked.on("error", none)
    asked.end()
  })
}

/** What the gate and core know of themselves (`GET /health/facts`). */
export async function askGateFacts(
  socketPath: string,
  limitMs: number = LIMIT_MS
): Promise<readonly Fact[] | undefined> {
  const checked = validateSetupFacts(
    await ask(socketPath, "GET", "/health/facts", 200, limitMs)
  )
  return checked.ok ? checked.value.facts : undefined
}

/** A single-use code for enrolling a phone (#78); a new one ends any earlier one that was not used. */
export async function askEnrolmentCode(
  socketPath: string,
  limitMs: number = LIMIT_MS
): Promise<GateEnrolmentCode | undefined> {
  const checked = validateGateEnrolmentCode(
    await ask(socketPath, "POST", "/enrolment-codes", 201, limitMs)
  )
  return checked.ok ? checked.value : undefined
}
