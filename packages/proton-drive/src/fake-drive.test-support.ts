import { createHash, randomBytes } from "node:crypto"
import {
  createMessage,
  decryptKey,
  encrypt,
  encryptSessionKey,
  generateKey,
  readPrivateKey,
  sign,
  type PrivateKey,
} from "openpgp"
import { computeKeyPassword } from "@protontech/crypto/srp"
import { fakeSrpServer } from "./fake-srp.test-support.ts"

// Proton Drive as a share link sees it, in memory: the same encryption (made with openpgp and
// this file's own code, not the reader's), the same routes and the same proof of the password.
// Everything in it is synthetic.

const VOLUME = "volume-1"
export const TOKEN = "SHARETOKEN"
export const URL_PASSWORD = "urlPassword1"
export const LINK = `https://drive.proton.me/urls/${TOKEN}#${URL_PASSWORD}`

export type FakeItem =
  | { name: string; folder: FakeItem[] }
  | {
      name: string
      content: string | Uint8Array
      mediaType?: string
      /** When its uploader says it last changed. */
      modified?: string
    }

export type Request = {
  method: string
  url: string
  headers: Headers
  body: string
}

type Node = {
  id: string
  parent: string | undefined
  children: string[]
  link: Record<string, unknown>
  blocks: Uint8Array[]
  name: string
}

const bytes = (text: string) => new Uint8Array(Buffer.from(text))
const base64 = (data: Uint8Array) => Buffer.from(data).toString("base64")
const sha256 = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("base64")

// openpgp declares these results through a streams package that eido does not install, so their
// kind is checked here instead of taken from the types.
async function armored(result: Promise<unknown>): Promise<string> {
  const value = await result
  if (typeof value !== "string") throw new Error("openpgp returned no text")
  return value
}
async function binary(result: Promise<unknown>): Promise<Uint8Array> {
  const value = await result
  if (!(value instanceof Uint8Array))
    throw new Error("openpgp returned no bytes")
  return value
}

async function lockedKey(passphrase: string) {
  const { privateKey } = await generateKey({
    userIDs: [{ name: "Drive key" }],
    type: "ecc",
    curve: "ed25519Legacy",
    passphrase,
    format: "armored",
  })
  return {
    armored: privateKey,
    key: await decryptKey({
      privateKey: await readPrivateKey({ armoredKey: privateKey }),
      passphrase,
    }),
  }
}

export type FakeDrive = {
  fetch: typeof fetch
  requests: Request[]
  /** The ids of the items by name. */
  id: (name: string) => string
  /** Changes a node's served metadata, to stand for a hostile or broken server. */
  alter: (name: string, change: (link: Record<string, unknown>) => void) => void
  /** Changes what one route answers, before the fake would. */
  intercept: (
    handler: (request: Request) => Response | undefined | Promise<Response>
  ) => void
}

export async function fakeDrive(options: {
  root: { name: string; folder: FakeItem[] }
  password?: string
  permissions?: number
  flags?: number
  blockSize?: number
}): Promise<FakeDrive> {
  const nodes = new Map<string, Node>()
  const password = `${URL_PASSWORD}${options.password ?? ""}`
  const owner = (await lockedKey("owner")).key
  const sharePassphrase = "share-passphrase"
  const share = await lockedKey(sharePassphrase)
  const salt = base64(randomBytes(16))
  const armoredSharePassphrase = await armored(
    encrypt({
      message: await createMessage({ binary: bytes(sharePassphrase) }),
      passwords: await computeKeyPassword(password, salt),
    })
  )
  const srp = await fakeSrpServer(password)

  const signed = async (data: Uint8Array, key: PrivateKey) =>
    armored(
      sign({
        message: await createMessage({ binary: data }),
        signingKeys: key,
        detached: true,
      })
    )
  const sealed = async (data: Uint8Array, to: PrivateKey) =>
    armored(
      encrypt({
        message: await createMessage({ binary: data }),
        encryptionKeys: to,
        signingKeys: owner,
      })
    )

  let count = 0
  async function add(
    item: FakeItem,
    parent: { id: string; key: PrivateKey } | undefined
  ): Promise<string> {
    const id = `item${String(++count)}`
    const parentKey = parent?.key ?? share.key
    const passphrase = `passphrase-${id}`
    const own = await lockedKey(passphrase)
    const folder = "folder" in item
    const sessionKey = {
      data: new Uint8Array(randomBytes(32)),
      algorithm: "aes256" as const,
    }
    const content = folder
      ? new Uint8Array()
      : typeof item.content === "string"
        ? bytes(item.content)
        : item.content
    const blockSize = options.blockSize ?? 4 * 1024 * 1024
    const blocks: Uint8Array[] = []
    if (!folder)
      for (let at = 0; at < content.length; at += blockSize)
        blocks.push(
          await binary(
            encrypt({
              message: await createMessage({
                binary: content.slice(at, at + blockSize),
              }),
              sessionKey,
              format: "binary",
            })
          )
        )
    const node: Node = {
      id,
      parent: parent?.id,
      children: [],
      blocks,
      name: item.name,
      link: {
        Link: {
          LinkID: id,
          ParentLinkID: parent?.id ?? null,
          Type: folder ? 1 : 2,
          Name: await sealed(bytes(item.name), parentKey),
          NameHash: "00",
          CreateTime: 1_760_000_000,
          ModifyTime: 1_760_000_000,
          TrashTime: null,
          SignatureEmail: "owner@example.invalid",
          NameSignatureEmail: "owner@example.invalid",
          NodeKey: own.armored,
          NodePassphrase: await armored(
            encrypt({
              message: await createMessage({ binary: bytes(passphrase) }),
              encryptionKeys: parentKey,
            })
          ),
          NodePassphraseSignature: await signed(bytes(passphrase), owner),
        },
        Membership: null,
        Sharing: null,
        Folder: folder
          ? {
              XAttr: null,
              IsImported: false,
              NodeHashKey: await sealed(bytes("hash-key"), own.key),
            }
          : null,
        File: folder
          ? null
          : {
              TotalEncryptedSize: blocks.reduce((n, b) => n + b.length, 0),
              MediaType: item.mediaType ?? "text/plain",
              ContentKeyPacket: base64(
                await encryptSessionKey({
                  ...sessionKey,
                  encryptionKeys: own.key,
                  format: "binary",
                })
              ),
              ContentKeyPacketSignature: await signed(sessionKey.data, own.key),
              ActiveRevision: {
                RevisionID: `rev-${id}`,
                CreateTime: 1_760_000_000,
                EncryptedSize: blocks.reduce((n, b) => n + b.length, 0),
                SignatureEmail: "owner@example.invalid",
                XAttr: await sealed(
                  bytes(
                    JSON.stringify({
                      Common: {
                        Size: content.length,
                        ModificationTime:
                          item.modified ?? "2026-12-01T10:00:00Z",
                      },
                    })
                  ),
                  own.key
                ),
                IsImported: false,
                Thumbnails: [],
              },
            },
      },
    }
    nodes.set(id, node)
    if (folder)
      for (const child of item.folder)
        node.children.push(await add(child, { id, key: own.key }))
    return id
  }
  const rootId = await add(options.root, undefined)

  const byName = (name: string): Node => {
    const node = [...nodes.values()].find((entry) => entry.name === name)
    if (node === undefined) throw new Error(`no item called ${name}`)
    return node
  }
  const reply = (body: Record<string, unknown>, status = 200) =>
    Response.json({ Code: status === 200 ? 1000 : 2501, ...body }, { status })
  const missing = () => reply({ Error: "This item does not exist" }, 422)

  const requests: Request[] = []
  let handler: Parameters<FakeDrive["intercept"]>[0] = () => undefined

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.hostname === "storage.example.proton.me") {
      const [, id = "", index = "0"] = url.pathname.split("/")
      const block = nodes.get(id)?.blocks[Number(index)]
      if (request.headers.get("pm-storage-token") !== `token-${id}-${index}`)
        return reply({}, 401)
      return block === undefined
        ? missing()
        : new Response(new Uint8Array(block))
    }
    const path = url.pathname
    if (path === `/drive/urls/${TOKEN}/info`)
      return reply({
        ...srp.challenge(),
        UrlPasswordSalt: srp.salt,
        SRPSession: "srp-session",
        Flags: options.flags ?? (options.password === undefined ? 2 : 3),
        VendorType: 0,
      })
    if (path === `/drive/urls/${TOKEN}/auth`) {
      const proof = srp.verify(JSON.parse(request.body))
      if (proof === undefined)
        return reply({ Error: "Incorrect password" }, 422)
      return reply({
        ServerProof: proof,
        UID: "session-uid",
        AccessToken: "session-token",
        Share: {
          VolumeID: VOLUME,
          LinkID: rootId,
          SharePasswordSalt: salt,
          ShareKey: share.armored,
          SharePassphrase: armoredSharePassphrase,
          PublicPermissions: options.permissions ?? 4,
        },
      })
    }
    if (
      request.headers.get("x-pm-uid") !== "session-uid" ||
      request.headers.get("authorization") !== "Bearer session-token"
    )
      return reply({}, 401)
    const children =
      /^\/drive\/unauth\/v2\/volumes\/volume-1\/folders\/(\w+)\/children$/.exec(
        path
      )
    if (children !== null) {
      const node = nodes.get(children[1] ?? "")
      return node === undefined
        ? missing()
        : reply({ LinkIDs: node.children, More: false, AnchorID: null })
    }
    if (path === "/drive/unauth/v2/volumes/volume-1/links") {
      const body = JSON.parse(request.body) as { LinkIDs: string[] }
      return reply({
        Links: body.LinkIDs.flatMap((id) => nodes.get(id)?.link ?? []),
      })
    }
    const revision =
      /^\/drive\/unauth\/v2\/volumes\/volume-1\/files\/(\w+)\/revisions\/rev-\1$/.exec(
        path
      )
    const file = nodes.get(revision?.[1] ?? "")
    if (file === undefined) return missing()
    const from = Number(url.searchParams.get("FromBlockIndex"))
    const manifest = Buffer.concat(
      file.blocks.map((block) => Buffer.from(sha256(block), "base64"))
    )
    return reply({
      Revision: {
        ManifestSignature: await signed(new Uint8Array(manifest), owner),
        Thumbnails: [],
        Blocks: file.blocks
          .map((block, at) => ({
            Index: at + 1,
            Hash: sha256(block),
            BareURL: `https://storage.example.proton.me/${file.id}/${String(at)}`,
            Token: `token-${file.id}-${String(at)}`,
            SignatureEmail: null,
          }))
          .filter((block) => block.Index >= from),
      },
    })
  }

  return {
    requests,
    fetch: async (input, init) => {
      const request: Request = {
        method: init?.method ?? "GET",
        url: input instanceof globalThis.Request ? input.url : String(input),
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : "",
      }
      requests.push(request)
      return (await handler(request)) ?? route(request)
    },
    id: (name) => `${VOLUME}~${byName(name).id}`,
    alter: (name, change) => {
      change(byName(name).link)
    },
    intercept: (next) => {
      handler = next
    },
  }
}
