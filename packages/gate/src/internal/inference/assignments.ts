import type { DatabaseSync } from "node:sqlite"
import { validateGateInferenceRoutes } from "@eido/schemas"
import type {
  GateInferenceRoutes,
  InferenceBucket,
  InferenceTaskKind,
  InferenceVendor,
} from "@eido/schemas"
import { canonicalize } from "../canonical"
import type { ControlAuthorization } from "../control-approvals"
import { ownerTable } from "../owner-table"

/** Every bucket list change is one signed policy.set ceremony on this target (ADR 0012). */
export const INFERENCE_ROUTES_TARGET = "inference-routes"

/**
 * The task kinds that may go to any remote vendor (ADR 0012, decision 2). Adding a kind is a code
 * change with its own issue and review: no configuration, bucket or signed policy can add one,
 * and a bucket that assigns a vendor to any other kind is refused when it is prepared.
 */
export const REMOTE_ELIGIBLE_KINDS: readonly InferenceTaskKind[] =
  Object.freeze(["ask.plan"])

/** The one kind that can carry Proton mail off the Mac, and only as the exception below. */
export const PROTON_MAIL_KIND: InferenceTaskKind = "digest.summarize"

/**
 * The vendors that may summarize mail that came from Proton Mail (ADR 0012, Lumo amendment).
 * Lumo is Proton's own model, so the mail goes back to the company that already carried it. This
 * is the only exception to `REMOTE_ELIGIBLE_KINDS`, and like it, only a code change can widen it.
 */
export const PROTON_MAIL_VENDORS: readonly InferenceVendor[] = Object.freeze([
  "lumo",
])

/** Whether a bucket is exactly the Proton mail summary bucket: that one kind, that one source. */
export function isProtonMailBucket(
  bucket: Pick<InferenceBucket, "kinds" | "sources">
): boolean {
  return (
    bucket.kinds.length === 1 &&
    bucket.kinds[0] === PROTON_MAIL_KIND &&
    bucket.sources?.length === 1 &&
    bucket.sources[0] === "proton-mail"
  )
}

/** The most buckets in a list (the schema's `maxItems`; a test holds the two together). */
export const MAX_BUCKETS = 16

/** The most escalation steps in one bucket (the schema's `maxItems`; a test holds them together). */
export const MAX_ESCALATION_STEPS = 2

/**
 * The rules the schema cannot say. Bucket names are
 * unique, a bucket names each kind once, and a vendor provider takes only remote-eligible kinds,
 * whether it is the bucket's provider or one of its `escalateTo` steps (the first refused kind
 * is named). The local providers take any kind. The one exception is the Proton mail summary
 * bucket, which a vendor in `PROTON_MAIL_VENDORS` may serve; `sources` belongs to that bucket
 * alone, so a list cannot say it narrows something it does not. Headroom has no Lumo route, so a
 * Lumo provider never takes `headroomProxy`.
 */
function problem({ buckets }: GateInferenceRoutes): string | undefined {
  const names = new Set<string>()
  for (const bucket of buckets) {
    if (names.has(bucket.name))
      return `bucket name "${bucket.name}" is used twice`
    names.add(bucket.name)
    if (new Set(bucket.kinds).size !== bucket.kinds.length)
      return `bucket "${bucket.name}" names a kind twice`
    const mail = isProtonMailBucket(bucket)
    const vendors = chain(bucket).filter(
      (provider) => typeof provider !== "string"
    )
    if (bucket.sources !== undefined && (!mail || vendors.length === 0))
      return `bucket "${bucket.name}" names a source, which only a vendor's ${PROTON_MAIL_KIND} bucket takes`
    for (const provider of vendors) {
      if (provider.vendor === "lumo" && provider.headroomProxy === true)
        return `bucket "${bucket.name}" sends lumo through Headroom, which has no route for it`
      if (mail && PROTON_MAIL_VENDORS.includes(provider.vendor)) continue
      const refused = bucket.kinds.find(
        (k) => !REMOTE_ELIGIBLE_KINDS.includes(k)
      )
      if (refused !== undefined)
        return `bucket "${bucket.name}" assigns ${provider.vendor} to ${refused}, which may not leave the Mac`
    }
  }
  return undefined
}

/** Everyone a bucket's requests may go to, in the order they are tried. */
function chain(
  bucket: InferenceBucket
): readonly InferenceBucket["provider"][] {
  return [bucket.provider, ...(bucket.escalateTo ?? [])]
}

/**
 * Whether a list sends no request to a vendor that did not get it before, or sooner than before.
 * Each bucket left has to be one of the old ones, in the old order, with at most its last steps
 * gone. That alone is not enough: the first bucket that fits wins, so taking away a local bucket
 * can hand its requests to a vendor's bucket below it. So every kind of request the lists tell
 * apart is also tried on both.
 */
function narrower(before: GateInferenceRoutes, after: GateInferenceRoutes) {
  const same = (a: unknown, b: unknown) => canonicalize(a) === canonicalize(b)
  let next = 0
  for (const bucket of after.buckets) {
    const at = before.buckets.findIndex(
      (old, index) => index >= next && old.name === bucket.name
    )
    const old = before.buckets[at]
    if (old === undefined) return false
    next = at + 1
    const { escalateTo: steps = [], ...rest } = bucket
    const { escalateTo: oldSteps = [], ...oldRest } = old
    if (!same(rest, oldRest) || !same(steps, oldSteps.slice(0, steps.length)))
      return false
  }
  const limits = before.buckets.flatMap(({ maxInputTokens }) =>
    maxInputTokens === undefined ? [] : [maxInputTokens]
  )
  const kinds = new Set(before.buckets.flatMap((bucket) => bucket.kinds))
  const tries = [...kinds].flatMap((kind) =>
    [false, true].flatMap((mail) =>
      [false, true].flatMap((gate) =>
        [...limits, Infinity].map((tokens) => ({ kind, mail, gate, tokens }))
      )
    )
  )
  return tries.every((request) => {
    const goes = ({ buckets }: GateInferenceRoutes) => {
      const bucket = buckets.find(
        (candidate) =>
          candidate.kinds.includes(request.kind) &&
          // The gate keeps Proton mail and its bucket to each other (proxy.ts); core only keeps
          // other mail out of it.
          (request.gate
            ? isProtonMailBucket(candidate) === request.mail
            : candidate.sources === undefined || request.mail) &&
          request.tokens <= (candidate.maxInputTokens ?? Infinity)
      )
      return bucket === undefined ? [] : chain(bucket)
    }
    const now = goes(after)
    return (
      now.every((provider) => typeof provider === "string") ||
      same(now, goes(before).slice(0, now.length))
    )
  })
}

/**
 * The signed bucket list. No stored list is an empty one, and everything runs local. A list that
 * does not verify throws: the gate refuses to serve it rather than fall back, so a core with no
 * list stays local and a core with a forged one never sees it.
 */
export const inferenceRoutes = ownerTable<GateInferenceRoutes>({
  target: INFERENCE_ROUTES_TARGET,
  table: "approved_inference_routes",
  action: "inference.routes.changed",
  name: "inference routes",
  hashName: "routesHash",
  validate: validateGateInferenceRoutes,
  problem,
  narrower,
  empty: { buckets: [] },
})

/** Prepares the signed ceremony over exactly this list; the list is the whole replacement. */
export const prepareInferenceRoutes = inferenceRoutes.prepare

/** Replaces the stored list only inside a verified, single-use owner approval of this exact list. */
export function setInferenceRoutes(
  db: DatabaseSync,
  value: unknown,
  authorization?: ControlAuthorization
): void {
  inferenceRoutes.set(db, value, authorization)
}

/** The list in force, verified on every call. */
export const approvedInferenceRoutes = inferenceRoutes.approved
