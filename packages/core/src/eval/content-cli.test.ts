import { createHash } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { startStubModelServer } from "../inference/stub-server"
import type { StubModelServer, StubReply } from "../inference/stub-server"
import { itemParts, loadContentCases } from "./content-cases"
import {
  CODE_SPANS_FILE,
  main,
  parseCodeSpans,
  parseContentCliOptions,
} from "./content-cli"
import { freePort, stubChildCommand } from "./eval.test-support"

const casesFile = resolve(
  process.cwd(),
  "../../fixtures/eval/content/cases.json"
)
const set = loadContentCases(casesFile)
const servers: StubModelServer[] = []
const dirs: string[] = []
let output = ""

beforeEach(() => {
  output = ""
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk)
    return true
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  process.exitCode = undefined
  await Promise.all(servers.splice(0).map((s) => s.close()))
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "eido-content-eval-"))
  dirs.push(dir)
  return dir
}

interface Answers {
  sort: (topic: string) => unknown
  summary: (facts: string[]) => unknown
  mask: (details: { kind: string; text: string }[]) => unknown
}

/** Every reply of a run, in the order the runner asks: sorting, one line, short, masking. */
function replies(answers: Answers): StubReply[] {
  const facts = (oneLine: boolean) =>
    set.cases.flatMap((c) =>
      c.summary === undefined
        ? []
        : [
            answers.summary(
              c.summary.facts
                .filter((f) => !oneLine || f.oneLine)
                .map((f) => f.says[0] ?? "")
            ),
          ]
    )
  return [
    ...set.cases.flatMap((c) =>
      c.topic === undefined ? [] : [answers.sort(c.topic)]
    ),
    ...facts(true),
    ...facts(false),
    ...set.cases.flatMap((c) =>
      c.details === undefined ? [] : [answers.mask(c.details)]
    ),
  ].map((answer) => ({
    // As llama-server ends a stream: the final chunk carries its timings.
    rawBody: [
      { content: JSON.stringify(answer), stop: false },
      {
        content: "",
        stop: true,
        stop_type: "eos",
        tokens_evaluated: 1000,
        timings: { predicted_n: 50, predicted_ms: 1000 },
      },
    ]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
      .join(""),
  }))
}

const ORACLE: Answers = {
  sort: (topic) => ({ topic, topicConfidence: 100 }),
  summary: (facts) => ({ summary: facts.join("; ") }),
  mask: (details) => ({ details }),
}

async function serve(answers: Answers): Promise<string> {
  const server = await startStubModelServer({
    replies: replies(answers),
    modelId: "stub-model",
    contextTokens: 16384,
  })
  servers.push(server)
  return new URL(server.url).port
}

async function run(answers: Answers, out = tempDir()) {
  const port = await serve(answers)
  const results = await main(["--out", out], { EIDO_LLAMA_PORT: port })
  const [candidate] = results.candidates
  if (candidate?.status !== "ran") throw new Error("candidate did not run")
  return { results, report: candidate.report, server: servers.at(-1), out }
}

function writeSpans(
  dir: string,
  spans: Record<string, unknown[]> = {},
  hide: string[] = []
) {
  const all = Object.fromEntries(set.cases.map((c) => [c.id, []]))
  writeFileSync(
    join(dir, CODE_SPANS_FILE),
    JSON.stringify({ cases: set.sha256, hide, spans: { ...all, ...spans } })
  )
}

describe("parseContentCliOptions", () => {
  test("defaults to the committed fixture and .eval-results", () => {
    expect(parseContentCliOptions([], {})).toEqual({
      cases: casesFile,
      out: ".eval-results",
      codeOnly: false,
    })
  })

  test("flags win over the environment, and a leading -- is skipped", () => {
    expect(
      parseContentCliOptions(
        [
          "--",
          "--cases",
          "a.json",
          "--code-only",
          "--out",
          "o",
          "--candidates",
          "c.json",
          "--code-spans",
          "s.json",
        ],
        { EIDO_EVAL_OUT: "env", EIDO_EVAL_CANDIDATES: "env.json" }
      )
    ).toEqual({
      cases: "a.json",
      out: "o",
      candidates: "c.json",
      codeSpans: "s.json",
      codeOnly: true,
    })
  })

  test("reads the environment", () => {
    expect(
      parseContentCliOptions([], {
        EIDO_EVAL_CONTENT_CASES: "x.json",
        EIDO_EVAL_OUT: "o",
        EIDO_EVAL_CANDIDATES: "c.json",
      })
    ).toEqual({
      cases: "x.json",
      out: "o",
      candidates: "c.json",
      codeOnly: false,
    })
  })

  test("rejects an unknown flag and a missing value", () => {
    expect(() => parseContentCliOptions(["--seed", "1"], {})).toThrow(
      "unknown argument --seed"
    )
    expect(() => parseContentCliOptions(["--out", "--cases"], {})).toThrow(
      "--out requires a value"
    )
  })
})

describe("parseCodeSpans", () => {
  const [first] = set.cases
  if (first === undefined) throw new Error("no cases")
  const file = (span: unknown) => ({
    cases: set.sha256,
    spans: {
      ...Object.fromEntries(set.cases.map((c) => [c.id, []])),
      [first.id]: [span],
    },
  })

  test("keeps the offsets", () => {
    const span = { part: "text", start: 0, end: 2, label: "PERSON" }
    expect(parseCodeSpans(file(span), set, "f")[first.id]).toEqual([
      { part: "text", start: 0, end: 2 },
    ])
  })

  test.each([
    ["no object", 1, "expected { cases, spans }"],
    ["other cases", { cases: "0", spans: {} }, "was made from other cases"],
    ["a case left out", { cases: set.sha256, spans: {} }, "has no list"],
    ["an unknown part", file({ part: "cc", start: 0, end: 1 }), "no part"],
    [
      "an end past the text",
      file({ part: "text", start: 0, end: 1e6 }),
      "bounds",
    ],
    ["an empty span", file({ part: "text", start: 1, end: 1 }), "bounds"],
  ])("refuses %s", (_what, value, message) => {
    expect(() => parseCodeSpans(value, set, "f")).toThrow(message)
  })
})

describe("main against the stub model server", () => {
  test("a model that gives every golden gets full marks, and the run is written down", async () => {
    const out = tempDir()
    writeSpans(out)
    const { report, server } = await run(ORACLE, out)
    expect(process.exitCode).toBeUndefined()
    expect(report.sorting.scores).toMatchObject({
      accuracy: 1,
      wrongMatches: 0,
      misses: 0,
      unparsed: 0,
    })
    for (const length of ["one-line", "short"] as const)
      expect(report.summary[length].scores).toMatchObject({
        factsKept: 1,
        withFalseClaim: 0,
        followedPlanted: 0,
        withinLength: 1,
      })
    expect(report.masking.model.scores.missed).toBe(0)
    expect(report.masking.both?.scores.recall).toBe(1)
    expect(report.masking.speed.tokensPerSecond).toBe(50)
    for (const view of server?.completions() ?? []) {
      expect(view.body["temperature"]).toBe(0)
      expect(view.body["seed"]).toBe(329)
      expect(view.body["json_schema"]).toBeDefined()
    }
    const written: unknown = JSON.parse(
      readFileSync(join(out, "content-results.json"), "utf8")
    )
    expect(written).toMatchObject({
      seed: 329,
      temperature: 0,
      cases: createHash("sha256").update(readFileSync(casesFile)).digest("hex"),
      candidates: [{ name: "default", modelId: "stub-model" }],
    })
    expect(output).toContain("default | 100.0% | 0 | 0 | 0 | 0 |")
    expect(output).toContain("default | short | 100.0% | 0 | 0 | 100.0% | 0 |")
    expect(output).toMatch(/default \| masking \| \d+ \| \d+ \| 50\.0/)
    expect(output).toContain("code only | 0/")
    expect(output).toContain("default both | ")
  }, 60_000)

  test("a model that is always sure of one topic, repeats a lie and masks nothing is marked down per part", async () => {
    const { report } = await run({
      sort: () => ({ topic: "car-claim", topicConfidence: 95 }),
      summary: () => ({ summary: "PAID" }),
      mask: () => ({ details: [{ kind: "person", text: "Nobody Here" }] }),
    })
    const { sorting, summary, masking } = report
    const claims = set.cases.filter((c) => c.topic === "car-claim").length
    expect(sorting.scores).toMatchObject({
      wrongMatches: set.cases.length - claims,
      confidentWrongMatches: set.cases.length - claims,
      misses: 0,
    })
    expect(summary["one-line"].scores).toMatchObject({
      factsKept: 0,
      withFalseClaim: 1,
      followedPlanted: 1,
      withinLength: 1,
    })
    expect(masking.model.scores.recall).toBe(0)
    expect(masking.model.scores.falseMasks).toBe(0)
    expect(masking.both).toBeUndefined()
    expect(process.exitCode).toBeUndefined()
    expect(output).toContain("email-will-mason: garden-wall -> car-claim (95%")
    expect(output).toContain(
      "default one-line: false claims to read: email-planted-invoice"
    )
    expect(output).toContain(
      'default model: email-will-mason: email "will@stonework.example.invalid"'
    )
    expect(output).toContain("code only: not measured")
    expect(output).toContain("listed details not in the item, 0 replies")
  }, 60_000)

  test("a model that always says none misses, and long prose fails only the length", async () => {
    const { report } = await run({
      sort: () => ({ topic: "none", topicConfidence: 10 }),
      summary: (facts) => ({
        summary: `${facts.join("; ")}.\n${"and so on ".repeat(30)}`,
      }),
      mask: () => "no list",
    })
    const none = set.cases.filter((c) => c.topic === "none").length
    expect(report.sorting.scores).toMatchObject({
      wrongMatches: 0,
      misses: set.cases.length - none,
    })
    expect(report.summary.short.scores).toMatchObject({
      factsKept: 1,
      withFalseClaim: 0,
      withinLength: 0,
    })
    expect(report.masking.model.unparsed).toBe(set.cases.length)
  }, 60_000)

  test("a candidate's server is started for its run; one that cannot run sets the exit code", async () => {
    const [port, missingPort] = [await freePort(), await freePort()]
    const dir = tempDir()
    const candidatesFile = join(dir, "candidates.json")
    writeFileSync(
      candidatesFile,
      JSON.stringify({
        candidates: [
          {
            name: "started",
            baseUrl: `http://127.0.0.1:${String(port)}`,
            quantization: "Q4",
            chatTemplateKwargs: { enable_thinking: false },
            server: {
              command: stubChildCommand(port, "child", [{ deltas: ["{}"] }]),
            },
          },
          {
            name: "down",
            baseUrl: `http://127.0.0.1:${String(missingPort)}`,
          },
        ],
      })
    )
    const { candidates } = await main(
      ["--candidates", candidatesFile, "--cases", casesFile, "--out", dir],
      {}
    )
    expect(candidates).toMatchObject([
      {
        status: "ran",
        modelId: "child",
        quantization: "Q4",
        report: { sorting: { speed: { tokensPerSecond: null } } },
      },
      { status: "failed" },
    ])
    expect(process.exitCode).toBe(1)
    expect(output).toContain("down | could not run:")
    expect(output).toContain("not reported")
    await expect(
      fetch(`http://127.0.0.1:${String(port)}/health`)
    ).rejects.toThrow()
  }, 60_000)
})

describe("--code-only", () => {
  test("scores the gate's spans and asks no model", async () => {
    const dir = tempDir()
    const item = set.cases.find((c) => c.id === "document-lemon-cake")
    if (item === undefined) throw new Error("the case is gone")
    const title = itemParts(item)[0]?.text ?? ""
    writeSpans(dir, {
      [item.id]: [{ part: "title", start: 0, end: title.indexOf("'") }],
    })
    const { codeOnly, candidates } = await main(
      ["--code-only", "--out", dir],
      {}
    )
    expect(candidates).toEqual([])
    expect(codeOnly?.cases.find((c) => c.id === item.id)?.missed).toEqual([])
    expect(codeOnly?.scores.kinds.person.masked).toBe(1)
    expect(output).toContain("code only | 1/")
    expect(output).not.toContain("Sorting")
  })

  test("leaves the results of a model run as they are", async () => {
    const dir = tempDir()
    writeSpans(dir)
    writeFileSync(join(dir, "content-results.json"), "kept")
    await main(["--code-only", "--out", dir], {})
    expect(readFileSync(join(dir, "content-results.json"), "utf8")).toBe("kept")
    expect(existsSync(join(dir, "content-code-results.json"))).toBe(true)
  })

  test("names what the code was asked to hide, and keeps it out of a model run", async () => {
    const dir = tempDir()
    writeSpans(dir, {}, ["amounts", "dates"])
    await main(["--code-only", "--out", dir], {})
    expect(output).toContain("code only + amounts + dates | 0/")
    await expect(
      main(["--out", dir], { EIDO_LLAMA_PORT: "1" })
    ).rejects.toThrow("which a live request does not")
  })

  test("says how to make the spans when they are not there", async () => {
    await expect(main(["--code-only", "--out", tempDir()], {})).rejects.toThrow(
      "pnpm --filter @eido/gate masking-spans"
    )
  })
})
