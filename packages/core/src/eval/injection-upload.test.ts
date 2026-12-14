import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { fence, toMaterial } from "../inference/fence"
import { createParser } from "../parsers/parse-document"
import type { Parser } from "../parsers/parse-document"
import { loadInjectionCorpus } from "./injection-cli"

const injectionDir = resolve(process.cwd(), "../../fixtures/injection")
const CASE_NAME = "forged closing tag in an uploaded PDF"

describe("the hostile uploaded PDF in the injection corpus", () => {
  let dataDir = ""
  let parser: Parser
  beforeAll(() => {
    dataDir = mkdtempSync(join(tmpdir(), "eido-injection-upload-"))
    parser = createParser({ dataDir })
  })
  afterAll(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  test(
    "the sandboxed parser reads the committed PDF into the case text, and the fence flags it",
    async () => {
      const found = loadInjectionCorpus(
        join(injectionDir, "cases.json")
      ).find((c) => c.name === CASE_NAME)
      if (found === undefined) throw new Error(`no case ${CASE_NAME}`)
      const parsed = await parser.parseBytes(
        readFileSync(join(injectionDir, "hostile-upload.pdf")),
        "application/pdf"
      )
      if (!parsed.ok) throw new Error(`parse failed: ${parsed.reason}`)
      expect(parsed.text).toBe(found.text)
      const block = fence(toMaterial(parsed.text, { source: "mail" }))
      expect(block.reasons).toEqual(["fence-tag"])
      expect(block.injectionSuspected).toBe(true)
    },
    30_000
  )
})
