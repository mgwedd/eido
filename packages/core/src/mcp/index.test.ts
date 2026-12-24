import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  createMcpClient,
  createSettingsToolkit,
  type ToolAuditRow,
} from "./index"

let root: string

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "eido-toolkit-"))
  await writeFile(
    path.join(root, "guide.md"),
    "# Guide\n\n## Push alerts\n\nPush alerts reach the phone only after the owner enrols a device.\n"
  )
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe("settings toolkit", () => {
  it("serves docs and tools over MCP, and audits each call", async () => {
    const rows: ToolAuditRow[] = []
    const { server } = createSettingsToolkit({
      docsRoot: root,
      config: () => ({}),
      posture: () => ({ fenced: true }),
      audit: (row) => void rows.push(row),
    })
    const client = createMcpClient((m) => server.handle(m))
    await client.initialize()
    expect((await client.listTools()).map((t) => t.name)).toEqual([
      "docs",
      "tools",
    ])
    const found = await client.callTool("docs", { query: "push alerts phone" })
    expect(found.content[0]?.text).toContain(
      `${path.basename(root)}/guide.md > Guide > Push alerts`
    )
    const status = await client.callTool("tools", {})
    expect(status.content[0]?.text).toBe(
      [
        "docs: read, enabled, approval none",
        "tools: read, enabled, approval none",
        "never offered: access_rules_change, passkey_add, passkey_revoke, stack_control, permission_override_set, money_move, permanent_delete, update_install",
      ].join("\n")
    )
    expect(rows.map((r) => [r.tool, r.outcome])).toEqual([
      ["docs", "ok"],
      ["tools", "ok"],
    ])
  })
})
