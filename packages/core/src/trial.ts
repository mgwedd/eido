import type { AddressInfo } from "node:net"
import type { DatabaseSync } from "node:sqlite"
import { trialReply } from "@eido/schemas"
import type { Logger, StackTrial } from "@eido/schemas"
import { hostHeader } from "./api/listen"
import type { LoopbackHost } from "./api/listen"
import { createApiServer } from "./api/server"
import { dataSchemaVersion } from "./ledger/db"

// Core's trial start (ADR 0024). The updater runs it on the real database while the old version is
// stopped, and may put that database back afterwards. It opens and migrates the index and the
// ledger and checks the settings. The data plane itself (`runDataPlane`: connectors, timers, model
// calls, the assistant's jobs, the stores that make their own tables) is not started at all.

type Outcome = Pick<StackTrial, "ok" | "problem" | "schema">

/**
 * Reads the settings, then opens the database, and stops at the first of the two that fails.
 * `settings` gives what opens the database, so a setting this version refuses is an answer.
 */
export function tryDataPlane(
  settings: () => () => DatabaseSync,
  onProblem: (
    problem: NonNullable<StackTrial["problem"]>,
    error: unknown
  ) => void
): Outcome {
  let problem: "settings" | "database" = "settings"
  try {
    const open = settings()
    problem = "database"
    const db = open()
    try {
      return { ok: true, schema: dataSchemaVersion(db) }
    } finally {
      db.close()
    }
  } catch (error) {
    onProblem(problem, error)
    return { ok: false, problem, schema: 0 }
  }
}

/** Answers `GET /trial` on the API's own address, and 503 to everything else. */
export async function serveTrial(
  trial: StackTrial,
  address: { host: LoopbackHost; port: number },
  log: Logger
): Promise<{ port: number; close: () => Promise<void> }> {
  // The Host to answer carries the port, known only once the server listens.
  let listenHost = ""
  const server = createApiServer((request) => {
    const { status, body } = trialReply(trial, listenHost, {
      method: request.method,
      path: new URL(request.url).pathname,
      host: request.headers.get("host") ?? undefined,
    })
    return Promise.resolve(
      Response.json(body, {
        status,
        headers: { "cache-control": "no-store" },
      })
    )
  }, log)
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(address.port, address.host, () => {
      server.off("error", reject)
      resolve()
    })
  })
  // listen on a host and port always yields an AddressInfo, never a pipe name.
  const { port } = server.address() as AddressInfo
  listenHost = hostHeader(address.host, port)
  return {
    port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) =>
          error === undefined ? resolve() : reject(error)
        )
        server.closeAllConnections()
      }),
  }
}
