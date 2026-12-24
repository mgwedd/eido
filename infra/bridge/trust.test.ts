import { execFileSync } from "node:child_process"
import { createHash, X509Certificate } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import {
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSecureContext, TLSSocket } from "node:tls"

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"

import { startTlsCertificate, trust, type TrustDeps } from "./trust.ts"

const BRIDGE =
  "/Applications/Proton Mail Bridge.app/Contents/MacOS/bridge --noninteractive"

/** A certificate made for this run; neither it nor its key is in the repo. */
let cert: string
let key: string
let raw: Buffer
let digest: string
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "eido-trust-"))
  try {
    execFileSync(
      "openssl",
      [
        ..."req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1".split(
          " "
        ),
        ...["-subj", "/CN=synthetic-bridge"],
        ...["-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")],
      ],
      { stdio: "ignore" }
    )
    cert = readFileSync(join(dir, "cert.pem"), "utf8")
    key = readFileSync(join(dir, "key.pem"), "utf8")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  raw = new X509Certificate(cert).raw
  digest = createHash("sha256").update(raw).digest("hex")
}, 60_000)

function setup(change: Partial<TrustDeps> = {}) {
  const out: string[] = []
  const err: string[] = []
  const did: unknown[] = []
  const deps: TrustDeps = {
    env: { EIDO_BRIDGE_IMAP_PORT: "1143" },
    listeners: () => Promise.resolve([BRIDGE]),
    certificate: () => Promise.resolve(raw),
    write: (path, text) => did.push(["write", path, text]),
    certificatePath: "/stack/bridge-cert.pem",
    saveSettings: (settings) => did.push(["save", settings]),
    reload: () => {
      did.push(["reload"])
      return Promise.resolve(0)
    },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...change,
  }
  return { deps, out, err, did }
}

describe("trust", () => {
  it("keeps the certificate Bridge shows, pins it and has eido read it", async () => {
    const t = setup()
    expect(await trust(t.deps)).toBe(0)
    expect(t.did).toEqual([
      ["write", "/stack/bridge-cert.pem", new X509Certificate(raw).toString()],
      [
        "save",
        {
          EIDO_BRIDGE_HOST: "127.0.0.1",
          EIDO_BRIDGE_CERT_PATH: "/stack/bridge-cert.pem",
          EIDO_BRIDGE_CERT_SHA256: digest,
        },
      ],
      ["reload"],
    ])
    expect(t.out[0]).toContain(digest.slice(0, 16))
  })

  it("can be run again, and passes on that eido did not come back", async () => {
    const t = setup({
      env: {
        EIDO_BRIDGE_IMAP_PORT: "1143",
        EIDO_BRIDGE_CERT_SHA256: digest,
      },
      reload: () => Promise.resolve(1),
    })
    expect(await trust(t.deps)).toBe(1)
    expect(t.out[0]).toBe("ok: eido trusts this Bridge already")
  })

  it("takes Bridge's own updated copy for Bridge", async () => {
    const t = setup({
      listeners: () =>
        Promise.resolve([
          "/Users/example/Library/Application Support/protonmail/bridge-v3/updates/3.0.0/bridge",
        ]),
    })
    expect(await trust(t.deps)).toBe(0)
  })

  it.each([
    ["split mode", { env: { EIDO_STACK_PLANE: "split" } }, "split"],
    ["no port", { env: {} }, "does not know Bridge's ports"],
    [
      "nothing on the port",
      { listeners: () => Promise.resolve([]) },
      "nothing answers on port 1143",
    ],
    [
      "another program on the port, even beside Bridge",
      { listeners: () => Promise.resolve([BRIDGE, "/tmp/mail-server"]) },
      "not Proton Mail Bridge",
    ],
  ])("changes nothing with %s", async (_name, change, message) => {
    const t = setup(change)
    expect(await trust(t.deps)).toBe(1)
    expect(t.err[0]).toContain(message)
    expect(t.did).toEqual([])
  })
})

describe("startTlsCertificate", () => {
  const servers: Server[] = []
  const sockets: Socket[] = []
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy()
  })
  afterAll(() => {
    for (const server of servers) server.close()
  })

  /** A mail server that greets with `greeting` and answers the first command with `answer`. */
  const serve = (greeting: string, answer: string, secure = false) =>
    new Promise<{ port: number; heard: string[] }>((resolve) => {
      const heard: string[] = []
      const server = createServer((socket) => {
        sockets.push(socket)
        socket.on("error", () => undefined)
        socket.write(greeting)
        socket.once("data", (chunk) => {
          heard.push(chunk.toString())
          if (answer === "") return void socket.end()
          socket.write(answer)
          if (secure)
            new TLSSocket(socket, {
              isServer: true,
              secureContext: createSecureContext({ cert, key }),
            }).on("error", () => undefined)
        })
      })
      servers.push(server)
      server.listen(0, "127.0.0.1", () =>
        resolve({ port: (server.address() as AddressInfo).port, heard })
      )
    })

  it("reads the certificate and says nothing but STARTTLS", async () => {
    const { port, heard } = await serve(
      "* OK Proton Mail Bridge\r\n",
      "a1 OK Begin TLS\r\n",
      true
    )
    expect((await startTlsCertificate(port)).equals(raw)).toBe(true)
    expect(heard).toEqual(["a1 STARTTLS\r\n"])
  })

  it.each([
    ["is not a mail server", "HTTP/1.1 200 OK\r\n", "", /not a mail server/],
    ["refuses", "* OK hi\r\n", "a1 NO not now\r\n", /refused STARTTLS/],
    ["hangs up", "* OK hi\r\n", "", /closed the connection/],
    ["shows no TLS", "* OK hi\r\n", "a1 OK\r\nplain\r\n", /./],
    ["never answers", "", "", /no answer on port/],
  ])("fails when the server %s", async (_name, greeting, answer, message) => {
    const { port } = await serve(greeting, answer)
    await expect(startTlsCertificate(port, 500)).rejects.toThrow(message)
  })

  it("fails when nothing listens", async () => {
    await expect(startTlsCertificate(1, 500)).rejects.toThrow(/ECONNREFUSED/)
  })
})
