#!/usr/bin/env node
/**
 * mcp-relay: the internet-facing half of remote access.
 *
 *   mcp-relay serve             run the relay (configured by environment; see config.ts)
 *   mcp-relay hash-passphrase   read a passphrase from stdin, print its scrypt hash
 *
 * Neither command prints a secret. `hash-passphrase` turns off terminal echo
 * while you type.
 */

import { createServer, type Server } from "node:http"

import { loadRelayConfig } from "./config.js"
import { hashPassphrase } from "./crypto.js"
import { createRelay } from "./server.js"
import { FileStateStore } from "./store.js"

function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, () => {
      server.off("error", reject)
      resolve()
    })
  })
}

async function serve(): Promise<void> {
  const config = loadRelayConfig()
  const relay = createRelay(config, {
    store: new FileStateStore(config.stateDir),
  })

  const publicServer = createServer(relay.publicApp)
  const agentServer = createServer(relay.agentApp)
  // Long polls last up to 30 seconds; keep the default request timeout above that.
  agentServer.requestTimeout = 60_000
  agentServer.headersTimeout = 15_000
  publicServer.headersTimeout = 15_000

  await listen(publicServer, config.listen.host, config.listen.port)
  await listen(agentServer, config.agentListen.host, config.agentListen.port)
  process.stderr.write(
    `mcp-relay: public ${config.publicUrl.origin} on ${config.listen.host}:${config.listen.port}, ` +
      `agent on ${config.agentListen.host}:${config.agentListen.port}\n`
  )

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      relay.close()
      publicServer.close()
      agentServer.close()
      setTimeout(() => process.exit(0), 2000).unref()
    })
  }
}

function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    const tty = stdin.isTTY === true
    if (tty) {
      process.stderr.write(prompt)
      stdin.setRawMode(true)
    }
    stdin.setEncoding("utf8")
    let value = ""
    const done = (err?: Error) => {
      stdin.off("data", onData)
      stdin.off("end", onEnd)
      if (tty) {
        stdin.setRawMode(false)
        process.stderr.write("\n")
      }
      stdin.pause()
      if (err) reject(err)
      else resolve(value)
    }
    const onEnd = () => done()
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\u0003") return done(new Error("cancelled"))
        if (ch === "\r" || ch === "\n") {
          if (tty) return done()
          continue
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1)
        else value += ch
      }
    }
    stdin.on("data", onData)
    stdin.on("end", onEnd)
    stdin.resume()
  })
}

async function hashPassphraseCommand(): Promise<void> {
  const first = await readHidden("Relay passphrase: ")
  if (first.length < 12)
    throw new Error("use a passphrase of at least 12 characters")
  if (process.stdin.isTTY) {
    const second = await readHidden("Again: ")
    if (second !== first) throw new Error("the two entries did not match")
  }
  process.stdout.write(`${await hashPassphrase(first)}\n`)
}

const command = process.argv[2]
const run =
  command === "serve"
    ? serve
    : command === "hash-passphrase"
      ? hashPassphraseCommand
      : undefined
if (!run) {
  process.stderr.write("usage: mcp-relay serve | hash-passphrase\n")
  process.exit(2)
}
run().catch((err: unknown) => {
  process.stderr.write(
    `mcp-relay: ${err instanceof Error ? err.message : String(err)}\n`
  )
  process.exit(1)
})
