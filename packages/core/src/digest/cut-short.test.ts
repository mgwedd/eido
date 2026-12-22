import { describe, expect, it } from "vitest"
import { estimateTokens } from "../inference/index"
import {
  blockBodies,
  fakeModel,
  harness,
  refsOf,
  syntheticThread,
} from "./digest.test-support"
import type { RecordedCall } from "./digest.test-support"
import type { Digest, DigestSubject } from "./types"

async function built(
  model: ReturnType<typeof fakeModel>,
  subject: DigestSubject,
  sectionTokens = 2000
) {
  const run = harness(model, { config: { sectionTokens } })
  run.service.scheduleDigest(subject)
  await run.service.whenIdle()
  return run
}

function digestOf(value: Digest | { status: string }): Digest {
  if (!("lines" in value)) throw new Error("digest expected")
  return value
}

const messagesCited = (digest: Digest): string[] => [
  ...new Set(
    digest.lines.flatMap((line) =>
      line.cites.map((cite) => ("messageId" in cite ? cite.messageId : ""))
    )
  ),
]

const sectionOver =
  (blocks: number, how: "reply" | "prompt" = "reply") =>
  (call: RecordedCall) =>
    call.kind === "section" && refsOf(call.content).length > blocks
      ? how
      : undefined

const mergeOver = (lines: number) => (call: RecordedCall) =>
  call.kind === "merge" &&
  (blockBodies(call.content)[0] ?? "").split("\n").length > lines
    ? ("reply" as const)
    : undefined

const errorText = (errors: unknown[]): string[] =>
  errors.map((e) => (e instanceof Error ? e.message : String(e)))

describe("a section reply that is cut short", () => {
  it.each(["reply", "prompt"] as const)(
    "halves the section and stores the lines of every half (cut %s)",
    async (how) => {
      const thread = syntheticThread(6)
      const run = await built(fakeModel({ cut: sectionOver(2, how) }), thread)
      const digest = digestOf(run.service.getDigest(thread))
      expect(digest.lines.map((l) => l.text)).toEqual([
        "covers m1 to m2",
        "covers m3 to m3",
        "covers m4 to m5",
        "covers m6 to m6",
      ])
      expect(messagesCited(digest)).toEqual([
        "m1",
        "m2",
        "m3",
        "m4",
        "m5",
        "m6",
      ])
    }
  )

  it("cuts one long message at the paragraph break in the middle", async () => {
    const first = `Synthetic roof quote. ${"alpha ".repeat(40)}`
    const second = `Synthetic fence quote. ${"bravo ".repeat(40)}`
    const thread = syntheticThread(1, () => `${first}\n\n${second}`)
    const model = fakeModel({
      cut: (call) =>
        (blockBodies(call.content)[0]?.length ?? 0) > 300 ? "reply" : undefined,
    })
    const run = await built(model, thread)
    expect(model.calls.slice(1).map((c) => blockBodies(c.content))).toEqual([
      [first],
      [second],
    ])
    expect(model.calls[1]?.content).toContain('ref="m1" part="1 of 2">')
    expect(model.calls[2]?.content).toContain('ref="m1" part="2 of 2">')
    expect(digestOf(run.service.getDigest(thread)).lines).toHaveLength(2)
  })

  it("asks for fewer lines when the section is too small to split", async () => {
    const thread = syntheticThread(1)
    const model = fakeModel({
      cut: (call) =>
        call.system.includes("at most 3 lines") ? undefined : "reply",
    })
    const run = await built(model, thread)
    expect(model.calls).toHaveLength(2)
    expect(digestOf(run.service.getDigest(thread)).lines).toHaveLength(1)
  })

  it("does not ask for fewer lines when it was the prompt that was cut", async () => {
    const model = fakeModel({ cut: () => "prompt" })
    const run = await built(model, syntheticThread(1))
    expect(model.calls).toHaveLength(1)
    expect(errorText(run.errors)).toEqual(["the model prompt was cut short"])
  })

  it("ends in one failure, and stores nothing, when every reply is cut", async () => {
    const thread = syntheticThread(6)
    const model = fakeModel({ cut: () => "reply" })
    const run = await built(model, thread)
    // Six messages, then three, two, one, and one again asking for fewer lines.
    expect(model.calls).toHaveLength(5)
    expect(errorText(run.errors)).toEqual(["the model reply was cut short"])
    expect(run.service.getDigest(thread)).toEqual({ status: "absent" })
  })

  it("stops at the retry limit of the build", async () => {
    // Forty messages in one section need 39 splits; one section allows 20.
    const thread = syntheticThread(40, (i) => `Note ${String(i)}.`)
    const run = await built(fakeModel({ cut: sectionOver(1) }), thread)
    expect(errorText(run.errors)).toEqual([
      "the model reply was cut short after 20 retries",
    ])
    expect(run.service.getDigest(thread)).toEqual({ status: "absent" })
  })

  it("reuses a section that was finished in halves when the build resumes", async () => {
    const thread = syntheticThread(6)
    let failing = true
    const model = fakeModel({
      cut: (call) =>
        refsOf(call.content)[0] === "m1" ? sectionOver(1)(call) : undefined,
      gate: (call) =>
        failing && refsOf(call.content).includes("m6")
          ? Promise.reject(new Error("synthetic stop"))
          : Promise.resolve(),
    })
    const run = await built(model, thread, 130)
    expect(errorText(run.errors)).toEqual(["synthetic stop"])
    const before = model.calls.length
    failing = false
    run.service.scheduleDigest(thread)
    await run.service.whenIdle()
    const resumed = model.calls
      .slice(before)
      .filter((c) => c.kind === "section")
    expect(resumed.flatMap((c) => refsOf(c.content))).not.toContain("m1")
    expect(messagesCited(digestOf(run.service.getDigest(thread)))).toContain(
      "m1"
    )
  })
})

describe("a merge reply that is cut short", () => {
  const thread = syntheticThread(12)
  const all = Array.from({ length: 12 }, (_, i) => `m${String(i + 1)}`)

  it("merges smaller groups and keeps every cited message", async () => {
    const model = fakeModel({ cut: mergeOver(3) })
    const run = await built(model, thread, 130)
    const digest = digestOf(run.service.getDigest(thread))
    expect(messagesCited(digest)).toEqual(all)
    expect(digest.coverage.linesDropped).toBe(0)
    expect(errorText(run.errors)).toEqual([])
  })

  it("keeps the lines as they are when no group can be merged", async () => {
    const model = fakeModel({
      cut: (call) => (call.kind === "merge" ? "reply" : undefined),
    })
    const run = await built(model, thread, 130)
    const digest = digestOf(run.service.getDigest(thread))
    const sectionLines = model.calls
      .filter((c) => c.kind === "section")
      .map((c) => {
        const refs = refsOf(c.content)
        return `covers ${refs[0] ?? ""} to ${refs[refs.length - 1] ?? ""}`
      })
    expect(digest.lines.map((l) => l.text)).toEqual(sectionLines)
    expect(messagesCited(digest)).toEqual(all)
    expect(digest.coverage.linesDropped).toBe(0)
  })

  it("does not send a line that alone is over the budget", async () => {
    const long = "w".repeat(600)
    const model = fakeModel({
      rawText: JSON.stringify({ lines: [{ text: long, cites: ["m1"] }] }),
    })
    const run = await built(
      model,
      syntheticThread(2, () => "x".repeat(60)),
      100
    )
    expect(model.calls.map((c) => c.kind)).toEqual(["section", "section"])
    expect(
      digestOf(run.service.getDigest(syntheticThread(2, () => "x".repeat(60))))
        .lines
    ).toHaveLength(2)
  })
})

describe("a message over the section budget", () => {
  // The estimate counts each of these characters as a token, three times a Latin letter.
  it("is summarized in pieces that fit, in a script the estimate weighs more", async () => {
    const paragraph = "\u5c4b\u6839".repeat(60)
    const long = "\u4fee\u7406".repeat(200)
    const thread = syntheticThread(1, () => `${paragraph}\n\n${long}`)
    const model = fakeModel()
    const run = await built(model, thread, 200)
    expect(errorText(run.errors)).toEqual([])
    const sections = model.calls.filter((c) => c.kind === "section")
    for (const call of sections) {
      expect(estimateTokens(call.content)).toBeLessThanOrEqual(200)
    }
    expect(sections.flatMap((c) => blockBodies(c.content)).join("")).toBe(
      `${paragraph}${long}`
    )
    expect(digestOf(run.service.getDigest(thread)).coverage.splitSegments).toBe(
      1
    )
  })
})
