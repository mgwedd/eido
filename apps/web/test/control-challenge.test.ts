import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { controlChallenge } from "@/lib/admin/control"

const { vectors } = JSON.parse(
  readFileSync(
    new URL(
      "../../../packages/schemas/vectors/control-challenge-vectors.json",
      import.meta.url
    ),
    "utf8"
  )
) as {
  vectors: {
    id: string
    purpose: string
    target: string
    approvalId: string
    payloadHash: string
    nonce: string
    challenge: string
  }[]
} // test fixture owned by this repo, not external input

// The web app signs `policy.set` ceremonies only.
it.each(vectors.filter((vector) => vector.purpose === "policy.set"))(
  "builds the gate's challenge for $id",
  async (vector) => {
    expect(
      await controlChallenge({
        purpose: "policy.set",
        target: vector.target,
        id: vector.approvalId,
        payloadHash: vector.payloadHash,
        nonce: vector.nonce,
      })
    ).toBe(vector.challenge)
  }
)
