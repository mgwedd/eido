import { describe, expect, it } from "vitest"
import { createHttpClient, isApiRead, isBlockRead } from "./http.ts"

const API = "https://drive-api.proton.me"
const VOLUME = `${API}/drive/unauth/v2/volumes/v1`

function withUser(address: string): string {
  const url = new URL(address)
  url.username = "someone"
  return url.href
}

describe("the requests that may leave", () => {
  it.each([
    ["GET", `${API}/drive/urls/ABC/info`],
    ["POST", `${API}/drive/urls/ABC/auth`],
    ["GET", `${VOLUME}/folders/f1/children?AnchorID=x`],
    ["POST", `${VOLUME}/links`],
    ["GET", `${VOLUME}/files/f1/revisions/r1?FromBlockIndex=1`],
  ])("%s %s", (method, url) => {
    expect(isApiRead(method, url)).toBe(true)
  })

  it.each([
    ["PUT", `${VOLUME}/links`],
    ["DELETE", `${VOLUME}/links`],
    ["POST", `${VOLUME}/folders`],
    ["POST", `${VOLUME}/files`],
    ["POST", `${VOLUME}/files/f1/revisions`],
    ["PUT", `${VOLUME}/files/f1/revisions/r1`],
    ["POST", `${VOLUME}/trash_multiple`],
    ["POST", `${VOLUME}/links/../trash_multiple`],
    ["GET", `${VOLUME}/links`],
    ["GET", `${API}/core/v4/users`],
    ["GET", "https://drive-api.proton.me.example.invalid/drive/urls/A/info"],
    ["GET", "http://drive-api.proton.me/drive/urls/ABC/info"],
    ["GET", withUser(`${API}/drive/urls/ABC/info`)],
    ["GET", "not an address"],
  ])("never %s %s", (method, url) => {
    expect(isApiRead(method, url)).toBe(false)
  })

  it.each([
    ["GET", "https://block-1.storage.proton.me/a", true],
    ["POST", "https://block-1.storage.proton.me/a", false],
    ["GET", "http://block-1.storage.proton.me/a", false],
    ["GET", "https://block-1.storage.proton.me:8443/a", false],
    ["GET", withUser("https://block-1.storage.proton.me/a"), false],
    ["GET", "https://storage-proton.me/a", false],
    ["GET", "https://127.0.0.1/a", false],
    ["GET", "", false],
  ])("a block by %s %s: %s", (method, url, allowed) => {
    expect(isBlockRead(method, url)).toBe(allowed)
  })
})

describe("a request that is not a read", () => {
  it("is refused before it is sent, as is one past the allowance", async () => {
    let sent = 0
    const allowance = { left: 1 }
    const client = createHttpClient(allowance, () => {
      sent += 1
      return Promise.resolve(Response.json({}))
    })
    const request = (method: string, url: string) => ({
      method,
      url,
      headers: new Headers(),
      timeoutMs: 1000,
    })
    await expect(
      client.fetchJson(request("DELETE", `${VOLUME}/links`))
    ).rejects.toMatchObject({ code: "not_a_read" })
    await expect(
      client.fetchBlob(request("POST", "https://a.proton.me/x"))
    ).rejects.toMatchObject({ code: "not_a_read" })
    expect(sent).toBe(0)
    const info = request("GET", `${API}/drive/urls/ABC/info`)
    await client.fetchJson(info)
    await expect(client.fetchJson(info)).rejects.toMatchObject({
      code: "too_many_requests",
    })
    expect(sent).toBe(1)
  })
})
