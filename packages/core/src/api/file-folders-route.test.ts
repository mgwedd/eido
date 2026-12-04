import { validateCoreApiFileFolders } from "@eido/schemas"
import { describe, expect, test, vi } from "vitest"
import { FileError } from "../connectors/files/path"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import { createApiHandler } from "./handler"
import type { FileFoldersDeps } from "./file-folders-route"

function setup(fileFolders?: FileFoldersDeps) {
  const profile = createProfileStore(openIndex(":memory:"), {
    audit: () => Promise.resolve(),
  })
  return createApiHandler({
    profile,
    allowedHosts: ["core.test"],
    ...(fileFolders === undefined ? {} : { fileFolders }),
  })
}

const get = (
  handle: ReturnType<typeof setup>,
  query: string,
  method = "GET"
): Promise<Response> =>
  handle(new Request(`http://core.test/files/folders${query}`, { method }))

describe("GET /files/folders", () => {
  test("lists the folders of the named root", async () => {
    const folders = vi.fn(() =>
      Promise.resolve({ folders: ["Taxes", "Taxes/2026"], truncated: false })
    )
    const response = await get(setup({ folders }), "?root=docs")
    const body: unknown = await response.json()
    expect(response.status).toBe(200)
    expect(body).toEqual({ folders: ["Taxes", "Taxes/2026"], truncated: false })
    expect(validateCoreApiFileFolders(body).ok).toBe(true)
    expect(folders).toHaveBeenCalledWith("docs")
  })

  test.each(["", "?root=", `?root=${"r".repeat(65)}`])(
    "needs a root id (%j)",
    async (query) => {
      const folders = vi.fn()
      const response = await get(setup({ folders }), query)
      expect(response.status).toBe(400)
      expect(folders).not.toHaveBeenCalled()
    }
  )

  test("answers 404 for a root the gate did not approve", async () => {
    const folders = vi.fn(() =>
      Promise.reject(new FileError("path_not_allowed"))
    )
    const response = await get(setup({ folders }), "?root=elsewhere")
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: { code: "not_found", message: "no such file root" },
    })
  })

  test("answers 503 when the helper could not list the root", async () => {
    const folders = vi.fn(() => Promise.reject(new FileError("read_failed")))
    const response = await get(setup({ folders }), "?root=docs")
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: { code: "gate_unavailable", message: "folders unavailable" },
    })
  })

  test("answers an unexpected failure as an internal error that quotes nothing", async () => {
    const folders = vi.fn(() => Promise.reject(new Error("secret path /x")))
    const response = await get(setup({ folders }), "?root=docs")
    expect(response.status).toBe(500)
    expect(JSON.stringify(await response.json())).not.toContain("secret")
  })

  test("is not served without a file connector, and only answers GET", async () => {
    expect((await get(setup(), "?root=docs")).status).toBe(404)
    const folders = vi.fn()
    const response = await get(setup({ folders }), "?root=docs", "POST")
    expect(response.status).toBe(405)
  })
})
