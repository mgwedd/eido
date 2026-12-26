// `bridge trust`: remembers the certificate of the Bridge that runs on this Mac, so the gate gives
// the Bridge password to that program and no other (ADR 0003). Bridge makes its own certificate,
// and a new one after it is installed again; nobody else vouches for it. So it is taken once, from
// the program that holds the mail port, and only when macOS says that this program carries Proton's
// signature, asked before the certificate is read and again after. A name or a path proves nothing:
// a program chooses its own. That stops a mistake and a program of another account. It does not stop
// one that runs as the owner and means to get through, such as by lending Bridge its own socket.
import { createHash, X509Certificate } from "node:crypto"
import { connect as connectTcp } from "node:net"
import { connect as connectTls } from "node:tls"

import {
  describeListeners,
  type Listener,
  type RunResult,
} from "../stack/ports.ts"
import { isGreeting, TIMEOUT_MS } from "./health.ts"

/**
 * Proton AG's team at Apple. Read from Proton's own Bridge 3.27.3 (the file its GitHub release and
 * Homebrew's cask name, SHA-256 5c33718a…, signed "Developer ID Application: Proton AG (2SB5Z68H26)");
 * the same in Proton's Lumo app (github.com/ProtonLumo/lumo-desktop, src-tauri/tauri.conf.json), on
 * mail.proton.me (/.well-known/apple-app-site-association) and in AutoPkg's recipe for Bridge
 * (github.com/jelockwood/recipes, ProtonMail Bridge).
 */
const PROTON_TEAM = "2SB5Z68H26"

/**
 * What the program on the port has to be: signed for release by Proton (Apple's two marks of a
 * Developer ID certificate, then the team), and Bridge itself. Another app of Proton's will not do,
 * since one that runs scripts would answer for whoever wrote the script.
 */
const BRIDGE_REQUIREMENT = [
  "anchor apple generic",
  "certificate 1[field.1.2.840.113635.100.6.2.6] exists",
  "certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
  `certificate leaf[subject.OU] = "${PROTON_TEAM}"`,
  '(identifier "bridge" or identifier "com.protonmail.bridge")',
].join(" and ")

/** Asks macOS whether the running program `pid` meets the requirement; `+` marks a process id. */
const codesignArgs = (pid: number): string[] => [
  "--verify",
  `-R=${BRIDGE_REQUIREMENT}`,
  `+${pid}`,
]

export type TrustDeps = {
  /** The environment with stack.env applied. */
  env: Readonly<Record<string, string | undefined>>
  listeners: (port: number) => Promise<Listener[]>
  /** `codesign` with these arguments. */
  codesign: (args: readonly string[]) => Promise<RunResult>
  certificate: (port: number) => Promise<Buffer>
  read: (path: string) => string | undefined
  /** Replaces the file atomically at mode 0600. */
  write: (path: string, text: string) => void
  remove: (path: string) => void
  /** Where the public certificate is kept. */
  certificatePath: string
  /** Writes these into stack.env, keeping the rest. */
  saveSettings: (settings: Readonly<Record<string, string>>) => void
  /** `stack reload`: the gate reads the new settings when it starts again. */
  reload: () => Promise<number>
  out: (line: string) => void
  err: (line: string) => void
}

/** Why the program on the port is not Proton's Bridge, or undefined when macOS says that it is. */
async function impostor(
  deps: Pick<TrustDeps, "codesign">,
  port: number,
  programs: readonly Listener[]
): Promise<string | undefined> {
  for (const program of programs) {
    const run = await deps.codesign(codesignArgs(program.pid))
    if (run.code !== 0)
      return `port ${port} belongs to a program without Proton's signature, ${describeListeners([program])}: ${run.stderr.trim() || `codesign exit ${run.code}`}. Nothing was changed.`
  }
  return undefined
}

const pidsOf = (programs: readonly Listener[]): string =>
  programs
    .map(({ pid }) => pid)
    .sort((a, b) => a - b)
    .join()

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
  const refused = await impostor(deps, port, programs)
  if (refused !== undefined) {
    err(`FAIL: ${refused}`)
    return 1
  }
  const raw = await deps.certificate(port)
  // The same programs, still Proton's: nobody took the port while the certificate was read.
  const now = await deps.listeners(port)
  const after =
    pidsOf(now) === pidsOf(programs)
      ? await impostor(deps, port, now)
      : `another program took port ${port} meanwhile. Nothing was changed; run this again.`
  if (after !== undefined) {
    err(`FAIL: ${after}`)
    return 1
  }
  const digest = createHash("sha256").update(raw).digest("hex")
  const old = env["EIDO_BRIDGE_CERT_SHA256"] ?? ""
  const known = old === digest
  if (!known && old !== "") {
    out(
      `Bridge has a new certificate since eido last trusted it: ${old.slice(0, 16)} before, ${digest.slice(0, 16)} now. Bridge makes one when it is installed again or the old one runs out.`
    )
    // The gate gives a password only to the Bridge it was typed for (`reconcileBridgePin`).
    out(
      "With a new certificate eido deletes the Bridge password it has. Enter it again in the app afterwards: Proton Mail, Enter the Bridge password. Bridge shows it when you type info."
    )
  }
  const before = deps.read(deps.certificatePath)
  deps.write(deps.certificatePath, new X509Certificate(raw).toString())
  try {
    deps.saveSettings({
      EIDO_BRIDGE_HOST: "127.0.0.1",
      EIDO_BRIDGE_CERT_PATH: deps.certificatePath,
      EIDO_BRIDGE_CERT_SHA256: digest,
    })
  } catch (error) {
    // The gate takes no certificate but the one the settings name by its hash.
    if (before === undefined) deps.remove(deps.certificatePath)
    else deps.write(deps.certificatePath, before)
    throw error
  }
  out(
    known
      ? "ok: eido trusts this Bridge already"
      : `ok: eido trusts the Bridge on this Mac now (certificate ${digest.slice(0, 16)})`
  )
  out("Starting eido again so it reads this.")
  return await deps.reload()
}

/**
 * The certificate an IMAP server on this Mac shows after STARTTLS. Nothing is signed in to, and
 * nothing is sent over the encrypted connection: Node holds the certificate against the Mac's
 * authorities as always, ends the connection because Bridge's is signed by nobody, and the
 * certificate is read in the moment before (`secure` comes ahead of that check).
 */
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
      const tls = connectTls({ socket }, () => tls.destroy())
      tls.prependOnceListener("secure", () =>
        resolve(tls.getPeerCertificate().raw)
      )
      tls.on("error", (error: Error) => fail(error.message))
    }
    socket.on("data", read)
  })
}
