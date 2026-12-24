// `bridge trust`: remembers the certificate of the Bridge that runs on this Mac, so the gate gives
// the Bridge password to that program and no other (ADR 0003). Bridge makes its own certificate,
// and a new one after it is installed again; nobody else vouches for it. So it is taken once, from
// the program that holds the mail port, and only when that program is Proton's Bridge.
import { createHash, X509Certificate } from "node:crypto"
import { connect as connectTcp } from "node:net"
import { connect as connectTls } from "node:tls"

import { isGreeting, TIMEOUT_MS } from "./health.ts"

/** Bridge itself, or the newer copy of itself it downloads and runs. */
const BRIDGE_PROGRAM = /\/Proton Mail Bridge\.app\/|\/protonmail\/bridge/

export type TrustDeps = {
  /** The environment with stack.env applied. */
  env: Readonly<Record<string, string | undefined>>
  /** The command lines of the programs listening on a port. */
  listeners: (port: number) => Promise<string[]>
  certificate: (port: number) => Promise<Buffer>
  /** Replaces the file atomically at mode 0600. */
  write: (path: string, text: string) => void
  /** Where the public certificate is kept. */
  certificatePath: string
  /** Writes these into stack.env, keeping the rest. */
  saveSettings: (settings: Readonly<Record<string, string>>) => void
  /** `stack reload`: the gate reads the new settings when it starts again. */
  reload: () => Promise<number>
  out: (line: string) => void
  err: (line: string) => void
}

export async function trust(deps: TrustDeps): Promise<number> {
  const { env, out, err } = deps
  if (env["EIDO_STACK_PLANE"] === "split") {
    err(
      "FAIL: EIDO_STACK_PLANE=split: the plane's gate reads its own copy of the certificate; see infra/README.md, Certificate pin"
    )
    return 1
  }
  const port = Number(env["EIDO_BRIDGE_IMAP_PORT"] ?? "")
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    err(
      "FAIL: eido does not know Bridge's ports yet. Save them in the app first: Proton Mail, Tell eido which account."
    )
    return 1
  }
  const programs = await deps.listeners(port)
  if (programs.length === 0) {
    err(
      `FAIL: nothing answers on port ${port}. Start Bridge, sign in to it, and check the port it shows when you type info.`
    )
    return 1
  }
  if (!programs.every((program) => BRIDGE_PROGRAM.test(program))) {
    err(
      `FAIL: port ${port} belongs to a program that is not Proton Mail Bridge: ${programs.join(", ")}. Nothing was changed.`
    )
    return 1
  }
  const raw = await deps.certificate(port)
  const digest = createHash("sha256").update(raw).digest("hex")
  const known = env["EIDO_BRIDGE_CERT_SHA256"] === digest
  deps.write(deps.certificatePath, new X509Certificate(raw).toString())
  deps.saveSettings({
    EIDO_BRIDGE_HOST: "127.0.0.1",
    EIDO_BRIDGE_CERT_PATH: deps.certificatePath,
    EIDO_BRIDGE_CERT_SHA256: digest,
  })
  out(
    known
      ? "ok: eido trusts this Bridge already"
      : `ok: eido trusts the Bridge on this Mac now (certificate ${digest.slice(0, 16)})`
  )
  out("Starting eido again so it reads this.")
  return await deps.reload()
}

/** The certificate an IMAP server on this Mac shows after STARTTLS. Nothing is signed in to. */
export function startTlsCertificate(
  port: number,
  timeoutMs: number = TIMEOUT_MS
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp({ host: "127.0.0.1", port })
    const fail = (why: string) => {
      socket.destroy()
      reject(new Error(why))
    }
    socket.setTimeout(timeoutMs, () => fail(`no answer on port ${port}`))
    socket.on("error", (error) => fail(error.message))
    socket.once("close", () => fail("Bridge closed the connection"))
    let text = ""
    let asked = false
    const read = (chunk: Buffer) => {
      text += chunk.toString("latin1")
      if (!text.endsWith("\r\n")) return
      const line = text
      text = ""
      if (!asked) {
        if (!isGreeting("imap", line))
          return fail(`port ${port} is not a mail server`)
        asked = true
        socket.write("a1 STARTTLS\r\n")
        return
      }
      if (!/^a1 OK/im.test(line)) return fail("Bridge refused STARTTLS")
      socket.off("data", read)
      // Not checked against anything: this is the first look, at a program already known by its path.
      const tls = connectTls({ socket, rejectUnauthorized: false }, () => {
        const { raw } = tls.getPeerCertificate()
        resolve(raw)
        tls.destroy()
      })
      tls.on("error", (error: Error) => fail(error.message))
    }
    socket.on("data", read)
  })
}
