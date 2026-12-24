import { describe, expect, it, vi } from "vitest"
import type { IndexedDocument } from "../index/ingest"
import { createInferenceQueue } from "../inference/queue"
import type {
  InferenceRequest,
  InferenceResult,
  ModelClient,
} from "../inference/types"
import { extractIngested, isExtractableMime, queuedModelClient } from "./ingest"
import type { ExtractionResult } from "./types"

function document(sha256: string, mime: string): IndexedDocument {
  return {
    sha256,
    source: "gmail",
    sourceRef: `ref-${sha256}`,
    mime,
    body: "x",
  }
}

const RESULT: ExtractionResult = {
  docId: "d",
  status: "ok",
  proposed: 0,
  verified: 0,
  needsConfirmation: 0,
  dropped: 0,
  passagesRead: 0,
  passagesTotal: 0,
  summary: "",
  confirmations: [],
  obligationIds: [],
  injectionReasons: [],
}

const REPLY: InferenceResult = {
  text: "{}",
  estimatedPromptTokens: 1,
  reportedPromptTokens: 1,
  truncationSuspected: false,
  finishReason: "stop",
}

const request = (marker: string): InferenceRequest => ({
  kind: "ask.answer",
  system: marker,
  messages: [],
})

describe("isExtractableMime", () => {
  it.each([
    "message/rfc822",
    "application/pdf",
    "text/plain",
    "text/markdown",
    "image/png",
    "application/vnd.google-apps.document",
  ])("reads %s", (mime) => {
    expect(isExtractableMime(mime)).toBe(true)
  })

  it.each([
    "application/x-eido-things-todo",
    "application/x-eido-proton-skipped",
    "application/vnd.google-apps.spreadsheet",
    "application/octet-stream",
  ])("does not read %s", (mime) => {
    expect(isExtractableMime(mime)).toBe(false)
  })
})

describe("queuedModelClient", () => {
  it("runs a foreground job before a background extraction call that is already queued", async () => {
    const order: string[] = []
    let releaseFirst: () => void = () => undefined
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const client: ModelClient = {
      complete: async (req) => {
        order.push(`model:${req.system}`)
        if (req.system === "first") await firstHeld
        return REPLY
      },
    }
    const queue = createInferenceQueue(client)
    const extraction = queuedModelClient(queue)

    const first = extraction.complete(request("first"))
    const second = extraction.complete(request("second"))
    const ask = queue.run("foreground", () => {
      order.push("ask")
      return Promise.resolve()
    })
    releaseFirst()
    await Promise.all([first, second, ask])

    expect(order).toEqual(["model:first", "ask", "model:second"])
  })

  it("drops a queued call when its signal aborts, without reaching the model", async () => {
    const seen: string[] = []
    let releaseFirst: () => void = () => undefined
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const client: ModelClient = {
      complete: async (req) => {
        seen.push(req.system)
        await firstHeld
        return REPLY
      },
    }
    const extraction = queuedModelClient(createInferenceQueue(client))
    const controller = new AbortController()

    const first = extraction.complete(request("first"))
    const second = extraction.complete(request("second"), {
      signal: controller.signal,
    })
    const rejected = expect(second).rejects.toMatchObject({
      name: "AbortError",
    })
    controller.abort()
    await rejected
    releaseFirst()
    await first

    expect(seen).toEqual(["first"])
  })

  it("passes the signal to the model call that is running", async () => {
    let received: AbortSignal | undefined
    let finish = (): void => undefined
    const client: ModelClient = {
      complete: (_req, opts) => {
        received = opts?.signal
        return new Promise((resolve) => {
          finish = () => {
            resolve(REPLY)
          }
        })
      },
    }
    const controller = new AbortController()

    const running = queuedModelClient(createInferenceQueue(client)).complete(
      request("only"),
      { signal: controller.signal }
    )

    await vi.waitFor(() => expect(received?.aborted).toBe(false))
    controller.abort()
    expect(received?.aborted).toBe(true)
    finish()
    await running
  })
})

describe("extractIngested", () => {
  const collect = () => {
    const results: string[] = []
    const errors: Array<[string, string]> = []
    return {
      results,
      errors,
      onResult: (sha: string) => {
        results.push(sha)
      },
      onError: (sha: string, error: unknown) => {
        errors.push([sha, error instanceof Error ? error.message : "?"])
      },
    }
  }

  it("hands each distinct extractable document to the extractor once, in order", async () => {
    const calls: string[] = []
    const seen = collect()

    const attempted = await extractIngested(
      {
        extractDocument: (sha) => {
          calls.push(sha)
          return Promise.resolve(RESULT)
        },
      },
      [
        document("aa", "message/rfc822"),
        document("bb", "application/x-eido-things-todo"),
        document("aa", "message/rfc822"),
        document("cc", "application/pdf"),
      ],
      seen
    )

    expect(calls).toEqual(["aa", "cc"])
    expect(seen.results).toEqual(["aa", "cc"])
    expect(attempted).toBe(2)
  })

  it("reports a failed document and goes on with the next", async () => {
    const seen = collect()

    await extractIngested(
      {
        extractDocument: (sha) =>
          sha === "aa"
            ? Promise.reject(new Error("model offline"))
            : Promise.resolve(RESULT),
      },
      [document("aa", "application/pdf"), document("bb", "application/pdf")],
      seen
    )

    expect(seen.errors).toEqual([["aa", "model offline"]])
    expect(seen.results).toEqual(["bb"])
  })

  it("stops before the next document once aborted and reports no error for the one cut short", async () => {
    const controller = new AbortController()
    const calls: string[] = []
    const seen = collect()

    await extractIngested(
      {
        extractDocument: (sha) => {
          calls.push(sha)
          controller.abort()
          return Promise.reject(new Error("aborted"))
        },
      },
      [document("aa", "application/pdf"), document("bb", "application/pdf")],
      { ...seen, signal: controller.signal }
    )

    expect(calls).toEqual(["aa"])
    expect(seen.errors).toEqual([])
  })

  it("lets pending I/O run between documents", async () => {
    const order: string[] = []

    await extractIngested(
      {
        extractDocument: (sha) => {
          order.push(sha)
          // Pending work that only a turn of the event loop can reach.
          if (sha === "aa") setImmediate(() => order.push("io"))
          return Promise.resolve(RESULT)
        },
      },
      [document("aa", "application/pdf"), document("bb", "application/pdf")],
      collect()
    )

    expect(order).toEqual(["aa", "io", "bb"])
  })

  it("does not start a document aborted while the event loop had its turn", async () => {
    const controller = new AbortController()
    const calls: string[] = []

    const attempted = await extractIngested(
      {
        extractDocument: (sha) => {
          calls.push(sha)
          setImmediate(() => controller.abort())
          return Promise.resolve(RESULT)
        },
      },
      [document("aa", "application/pdf"), document("bb", "application/pdf")],
      { ...collect(), signal: controller.signal }
    )

    expect(calls).toEqual(["aa"])
    expect(attempted).toBe(1)
  })

  it("passes the signal to the extractor", async () => {
    const controller = new AbortController()
    let received: AbortSignal | undefined

    await extractIngested(
      {
        extractDocument: (_sha, opts) => {
          received = opts?.signal
          return Promise.resolve(RESULT)
        },
      },
      [document("aa", "application/pdf")],
      { ...collect(), signal: controller.signal }
    )

    expect(received).toBe(controller.signal)
  })
})
