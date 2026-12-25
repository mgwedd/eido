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

const BRIDGE = { pid: 4711, command: "bridge" }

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

const CERT = "/stack/bridge-cert.pem"

function setup(change: Partial<TrustDeps> = {}) {
  const out: string[] = []
  const err: string[] = []
  const did: unknown[] = []
  const asked: string[] = []
  const deps: TrustDeps = {
    env: { EIDO_BRIDGE_IMAP_PORT: "1143" },
    listeners: () => Promise.resolve([BRIDGE]),
    codesign: (args) => {
      asked.push(args.join(" "))
      return Promise.resolve({
        code: args.at(-1) === `+${BRIDGE.pid}` ? 0 : 3,
        stdout: "",
        stderr: "",
      })
    },
    certificate: () => Promise.resolve(raw),
    read: () => undefined,
    write: (path, text) => did.push(["write", path, text]),
    remove: (path) => did.push(["remove", path]),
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
  return { deps, out, err, did, asked }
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
    expect(t.out.join("\n")).not.toContain("password")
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
    expect(t.out.join("\n")).not.toContain("password")
  })

  it.each([
    ["puts the old certificate back", "old", ["write", CERT, "old"]],
    ["leaves none where there was none", undefined, ["remove", CERT]],
  ])("%s when its pin cannot be saved", async (_name, old, last) => {
    const t = setup({
      read: () => old,
      saveSettings: () => {
        throw new Error("stack.env cannot be read")
      },
    })
    await expect(trust(t.deps)).rejects.toThrow("stack.env cannot be read")
    expect(t.did).toHaveLength(2)
    expect(t.did.at(-1)).toEqual(last)
  })

  it("asks macOS for Proton's signature on that process, before the certificate and after", async () => {
    const t = setup()
    expect(await trust(t.deps)).toBe(0)
    const question =
      '--verify -R=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "2SB5Z68H26" and (identifier "bridge" or identifier "com.protonmail.bridge") +4711'
    expect(t.asked).toEqual([question, question])
  })

  it("says that an earlier certificate is replaced and its password goes, before anything is changed", async () => {
    let toldFirst: string[] = []
    const t = setup({
      write: () => {
        toldFirst = [...t.out]
      },
      env: {
        EIDO_BRIDGE_IMAP_PORT: "1143",
        EIDO_BRIDGE_CERT_SHA256: "ab".repeat(32),
      },
    })
    expect(await trust(t.deps)).toBe(0)
    expect(t.out[0]).toContain(
      `abababababababab before, ${digest.slice(0, 16)} now`
    )
    expect(toldFirst.join("\n")).toContain(
      "eido deletes the Bridge password it has. Enter it again"
    )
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
      "a program that only calls itself Bridge",
      { listeners: () => Promise.resolve([{ pid: 66, command: "bridge" }]) },
      "port 1143 belongs to a program without Proton's signature, pid 66 (bridge)",
    ],
    [
      "another program on the port, even beside Bridge",
      {
        listeners: () =>
          Promise.resolve([BRIDGE, { pid: 66, command: "node" }]),
      },
      "pid 66 (node)",
    ],
    [
      "no codesign to ask",
      {
        codesign: () =>
          Promise.resolve({ code: 127, stdout: "", stderr: "ENOENT" }),
      },
      "ENOENT",
    ],
  ])("changes nothing with %s", async (_name, change, message) => {
    const t = setup(change)
    expect(await trust(t.deps)).toBe(1)
    expect(t.err[0]).toContain(message)
    expect(t.did).toEqual([])
  })
})

describe("a program that takes the port while the certificate is read", () => {
  it.each([
    ["another process", [{ pid: 66, command: "bridge" }], 0, "took port 1143"],
    ["the same process, no longer Proton's", [BRIDGE], 1, "signature"],
  ])("changes nothing: %s", async (_name, later, code, message) => {
    let read = false
    const t = setup({
      listeners: () => Promise.resolve(read ? later : [BRIDGE]),
      codesign: () =>
        Promise.resolve({ code: read ? code : 0, stdout: "", stderr: "" }),
      certificate: () => {
        read = true
        return Promise.resolve(raw)
      },
    })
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
    new Promise<{
      port: number
      heard: string[]
      /** What came over the encrypted connection, once it is over. */
      inside: Promise<string>
    }>((resolve) => {
      const heard: string[] = []
      let over: (text: string) => void = () => undefined
      const inside = new Promise<string>((done) => {
        over = done
      })
      const server = createServer((socket) => {
        sockets.push(socket)
        socket.on("error", () => undefined)
        socket.write(greeting)
        socket.once("data", (chunk) => {
          heard.push(chunk.toString())
          if (answer === "") return void socket.end()
          socket.write(answer)
          if (!secure) return
          let text = ""
          new TLSSocket(socket, {
            isServer: true,
            secureContext: createSecureContext({ cert, key }),
          })
            .on("data", (data: Buffer) => (text += data.toString()))
            .on("error", () => undefined)
            .on("close", () => over(text))
        })
      })
      servers.push(server)
      server.listen(0, "127.0.0.1", () =>
        resolve({
          port: (server.address() as AddressInfo).port,
          heard,
          inside,
        })
      )
    })

  it("reads the certificate and says nothing but STARTTLS", async () => {
    const { port, heard, inside } = await serve(
      "* OK Proton Mail Bridge\r\n",
      "a1 OK Begin TLS\r\n",
      true
    )
    expect((await startTlsCertificate(port)).equals(raw)).toBe(true)
    expect(heard).toEqual(["a1 STARTTLS\r\n"])
    expect(await inside).toBe("")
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
