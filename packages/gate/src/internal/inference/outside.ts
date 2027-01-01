import { createHash, randomBytes, randomInt } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import {
  APPLE_PROMPT_BYTES,
  createStandIns,
  foldText,
  givenAway,
  heldTo,
  isModelParty,
  maskedText,
  maskText,
  mentionsSecret,
  MOST_GIVEN,
  OUTSIDE_ANSWER_TOKENS,
  OUTSIDE_PROMPT_BYTES,
  OUTSIDE_SYSTEM,
  outsideItem,
  outsidePrompt,
  parseThing,
  partsHoldSecret,
  secretsOf,
  seeZone,
  sensitiveText,
  standInsIn,
  validateGateOutsideReply,
  validateGateOutsideRequest,
  validateInferenceVendor,
  viewItem,
  withoutGiven,
} from "@eido/schemas"
import type {
  AccessHide,
  AccessItem,
  AccessSegment,
  GateAccessRules,
  GateAuditAction,
  GateOutsideReply,
  GateOutsideRequest,
  InferenceVendor,
  OutsideItem,
} from "@eido/schemas"
import { accessLayers } from "../access/layers"
import { factsOf } from "../assistant/shown"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { decideItem } from "../decisions/places"
import type { VendorAnswer } from "../health/seen"
import { apiError } from "../http"
import type { Log, Reply } from "../http"
import { choiceInForce } from "../messages/scope"
import { allowAttempt } from "../rate-limit"
import type { RateState } from "../rate-limit"
import { sensitiveWords } from "../sensitivity"
import type { SensitivityConfig } from "../sensitivity"
import { atomically } from "../transaction"
import type { HeadroomAddress } from "./headroom"
import { outsideModel } from "./models"
import { failureReply, refusalReply } from "./replies"
import type { RefusalReason } from "./replies"
import { callVendor } from "./vendor-call"
import type { HeadroomUse } from "./vendor-call"
import { vendorRequest } from "./vendors"

// `POST /inference/outside` (ADR 0012, ADR 0023): the one place text goes to an AI model outside
// eido. Core sends one question of the owner's and the items to answer it from, each with the facts
// it knows. The gate decides on every item again from the rules in force, takes out what they hide,
// writes the prompt itself, adds the vendor key only it holds and makes the call. A refusal sends
// nothing. A call is in the audit log before anything of it leaves the Mac, and how it ended is a
// second row; a refusal is one row. The rows, an error and the log hold hashes, counts and which
// rule opened it: never a word of the question, an item or the answer.
//
// The key can take a while to read, so it is read first. What follows, from the last look at the
// rules to the request, happens in one go: a rule the owner closed is closed for this question too.
//
// Apple's model runs in a process on this Mac that the gate does not talk to. The same checks run
// and a row is written, and core gets the finished prompt to hand over.

/** Most calls to one reader in a fixed one-hour window, counted from the gate's start. */
export const CALLS_PER_HOUR = 60
/**
 * Most questions in that window, for all readers and refused ones included: each writes to a log
 * that only grows. What comes after them is turned away and not written down.
 */
export const QUESTIONS_PER_HOUR = 300
const HOUR_MS = 60 * 60 * 1000
/** One try at a provider, and everything from the question's arrival to its answer. */
const TRY_MS = 60_000
const WHOLE_MS = 90_000
/** A shorter value can stand in another word or number by chance. */
const CHECKED_LENGTH = 6

/** What one row holds. */
type CallRecord = {
  kind: "ask.answer"
  party: string
  /** What opened the items: `dial`, or the `thing` of a line, with no item's id. */
  rules: string[]
  items: number
  /** How many places had something taken out, whether a stand-in took its place or not. */
  hidden: number
  vendor: InferenceVendor | null
  model: string | null
  requestSha256: string
  replySha256: string | null
  inputTokens: number | null
  outputTokens: number | null
  startedAt: string
  durationMs: number
  /** `started`, `ok`, `cleared`, `refused:<reason>` or `failed:<reason>`. */
  outcome: string
  headroom: HeadroomUse
  headroomRetrievals: number
  /** The row of the call that this one says the end of. */
  startedSeq: number | null
}

const actionOf = ({ outcome, startedSeq }: CallRecord): GateAuditAction =>
  startedSeq !== null
    ? "inference.remote.ended"
    : outcome.startsWith("refused:")
      ? "inference.remote.refused"
      : "inference.remote"

/**
 * Writes one row in `inference_remote_calls` and its audit row, whose detail hash covers exactly
 * those fields, in one transaction. Gives the audit row's number.
 */
function writeRecord(db: DatabaseSync, call: CallRecord): number {
  return atomically(db, () => {
    const { seq } = append(db, {
      actor: "data-plane",
      action: actionOf(call),
      target: call.party,
      detailHash: payloadHash(call),
    })
    db.prepare(
      `INSERT INTO inference_remote_calls (audit_seq, kind, party, rules, items, hidden, vendor,
         model, request_sha256, reply_sha256, input_tokens, output_tokens, started_at, duration_ms,
         outcome, headroom, headroom_retrievals, started_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      seq,
      call.kind,
      call.party,
      JSON.stringify(call.rules),
      call.items,
      call.hidden,
      call.vendor,
      call.model,
      call.requestSha256,
      call.replySha256,
      call.inputTokens,
      call.outputTokens,
      call.startedAt,
      call.durationMs,
      call.outcome,
      call.headroom,
      call.headroomRetrievals,
      call.startedSeq
    )
    return seq
  })
}

/** What a question is decided by, with a hash that says whether it is still the same. */
type Basis = {
  layers: readonly GateAccessRules[]
  sensitivity: SensitivityConfig
  /** The owner's choice of Messages conversations, when it verifies (ADR 0017). */
  messages: string | undefined
  hash: string
}

type Cleared =
  | {
      ok: true
      prompt: string
      standIns: GateOutsideReply["standIns"]
      hidden: number
      rules: string[]
    }
  | { ok: false; reason: RefusalReason; rules: string[] }

const bytes = (text: string) => Buffer.byteLength(text, "utf8")

/** A rule as the log names it. An item's id is the owner's data, so only its area is kept. */
function auditedRule(thing: string): string {
  const parsed = parseThing(thing)
  return parsed?.kind === "item" ? `item:${parsed.area}` : thing
}

/** The stretches of a masked text that have nothing in their place. */
const gapsIn = (segments: readonly AccessSegment[] = []): number =>
  segments.filter((segment) => "hidden" in segment).length

/**
 * Whether a question speaks of a password, a PIN, a code, a sign-in or a key at all. It can hold one
 * in a way no finder tells from other words ("is velvetorchard still our wifi password?"), so it is
 * answered on the Mac.
 */
const speaksOfSecret = (question: string): boolean =>
  mentionsSecret(question) || /\bkeys?\b/iu.test(foldText(question))

/**
 * The prompt for one reader, or why there is none. Every item has to be open: one that is not
 * refuses the whole question, since core was wrong about the rules and could be about the rest.
 */
function clear(
  { layers, sensitivity, messages: chosen }: Basis,
  { party, question, today, items, messages }: GateOutsideRequest
): Cleared {
  if (!isModelParty(party))
    return { ok: false, reason: "not_a_model", rules: [] }
  const words = sensitiveWords(sensitivity)
  const mark = randomBytes(8).toString("hex")
  const { standIn, table } = createStandIns(
    [question, JSON.stringify(items)],
    (below) => randomInt(below)
  )
  const rules = new Set<string>()
  const refuse = (reason: RefusalReason): Cleared => ({
    ok: false,
    reason,
    rules: [...rules],
  })
  const given = givenAway(
    secretsOf([
      ...items.flatMap(({ who = "", about = "", text = "", summary = "" }) => [
        { text: who },
        { text: about, under: who },
        { text, under: `${who}\n${about}` },
        { text: summary, under: `${who}\n${about}` },
      ]),
      { text: question },
    ])
  )
  // The owner may have closed a conversation that core still holds texts of.
  if (
    items.some(({ area }) => area === "texts") &&
    (chosen === undefined || messages !== chosen)
  )
    return refuse("not_open")
  if (given.length > MOST_GIVEN) return refuse("still_there")
  if (speaksOfSecret(question)) return refuse("sensitive")
  const hidden = new Set<AccessHide>()
  const names = new Set<string>()
  const views: OutsideItem[] = []
  for (const item of items) {
    const own = decideItem(layers, party, {
      area: item.area,
      id: item.id,
      ...(item.partOf === undefined ? {} : { partOf: item.partOf }),
      facts: factsOf(item),
      matches: item.matches,
    })
    const level = heldTo(own, layers, { area: item.area, party }, item.keptIn)
    const zone = seeZone(level.see)
    if (zone === "nothing" || zone === "count") return refuse("not_open")
    rules.add(auditedRule(level.readFrom))
    // What was taken out of this item. Another one may show the same detail, if its rule does.
    const taken: string[] = []
    const whole: AccessItem = item
    const view = viewItem(whole, level, {
      ...words,
      secretsFirst: true,
      standIn: (label, value) => {
        // A name can stand in another word; every other kind is only itself.
        if (label !== "name") taken.push(value)
        return standIn(label, value)
      },
    })
    if (view === undefined || view === "count") return refuse("not_open")
    if (view.withheld === true) return refuse("sensitive")
    const sent: OutsideItem = { tag: item.tag, view }
    const written = outsideItem(sent, mark)
    if (
      taken.some(
        (value) => value.length >= CHECKED_LENGTH && written.includes(value)
      )
    )
      return refuse("still_there")
    views.push(sent)
    for (const kind of level.hide) hidden.add(kind)
    for (const name of [...item.names, ...(item.who ? [item.who] : [])])
      names.add(name)
  }
  const hide = [...hidden]
  if (hidden.has("sensitive") && sensitiveText(question, words))
    return refuse("sensitive")
  const masked = maskText(question, {
    hide,
    names: [...names],
    ...words,
    secretsFirst: true,
    standIn,
  })
  const asked = maskedText(masked)
  if (partsHoldSecret(views, asked)) return refuse("still_there")
  // One mail says the password, and the next one or the question only repeats it. Core hides those,
  // since it alone knows what stood there; one that is left has the whole question refused.
  if (
    [
      asked,
      ...views.flatMap(({ view }) =>
        [view.who, view.about, view.text].map((part) => maskedText(part ?? []))
      ),
    ].some((part) => withoutGiven(part, given) !== part)
  )
    return refuse("still_there")
  const prompt = outsidePrompt(views, asked, today, mark)
  if (
    bytes(prompt) >
    (party === "apple" ? APPLE_PROMPT_BYTES : OUTSIDE_PROMPT_BYTES)
  )
    return refuse("too_large")
  const standIns = table()
  // What core gets back has a limit of its own, and past it the answer could not be read there.
  if (
    !validateGateOutsideReply({
      status: "cleared",
      system: OUTSIDE_SYSTEM,
      prompt,
      standIns,
    }).ok
  )
    return refuse("too_large")
  const gaps = [
    ...views.flatMap(({ view }) => [
      view.who,
      view.when,
      view.about,
      view.text,
    ]),
    masked,
  ].reduce((sum, part) => sum + gapsIn(part), 0)
  return {
    ok: true,
    prompt,
    standIns,
    hidden: gaps + standInsIn(prompt, standIns),
    rules: [...rules],
  }
}

/** What `work` gives, or a rejection as soon as the signal ends the wait for it. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new Error("no longer waited for"))
    if (signal.aborted) stop()
    signal.addEventListener("abort", stop, { once: true })
    void work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", stop))
  })
}

export type OutsideInferenceOptions = {
  db: DatabaseSync
  /** Finds a vendor's key for one call: in the vault, or where the owner signed it is (ADR 0021). */
  vendorKey: (vendor: InferenceVendor) => Promise<string | undefined>
  /** The current sensitivity config; read per call because the owner can change it. */
  sensitivity: () => SensitivityConfig
  /** Where Headroom answers, when the owner set it up. */
  headroom?: HeadroomAddress | undefined
  log: Log
  fetch?: typeof fetch
  now?: () => number
  /** How long one try may take, and the whole of it. */
  limits?: { tryMs: number; wholeMs: number }
  /** Told how each vendor answered, and whether Headroom took the call, for the doctor. */
  onVendor?: (
    vendor: InferenceVendor,
    answer: VendorAnswer,
    headroom: HeadroomUse
  ) => void
}

/** Handles one parsed `POST /inference/outside` body. `closed` aborts when core stopped waiting. */
export type OutsideInference = (
  body: unknown,
  closed?: AbortSignal
) => Promise<Reply>

export function createOutsideInference(
  options: OutsideInferenceOptions
): OutsideInference {
  const { db } = options
  const now = options.now ?? Date.now
  const limits = options.limits ?? { tryMs: TRY_MS, wholeMs: WHOLE_MS }
  const rate: RateState = new Map()
  const basis = (): Basis => {
    const layers = accessLayers(db)
    const sensitivity = options.sensitivity()
    const messages = choiceInForce(db)
    return {
      layers,
      sensitivity,
      messages,
      hash: payloadHash({ layers, sensitivity, messages: messages ?? null }),
    }
  }

  return async (value, closed) => {
    const startMs = now()
    if (!allowAttempt(rate, "questions", startMs, QUESTIONS_PER_HOUR, HOUR_MS))
      return refusalReply("rate_limited")
    const over = AbortSignal.timeout(limits.wholeMs)
    const ended = closed === undefined ? over : AbortSignal.any([over, closed])
    const parsed = validateGateOutsideRequest(value)
    if (!parsed.ok)
      return apiError(
        400,
        "invalid_request",
        "the request is not a question with items"
      )
    const request = parsed.value
    let requestSha256: string
    try {
      requestSha256 = payloadHash(request)
    } catch {
      return apiError(
        400,
        "invalid_request",
        "the request holds text that cannot be hashed"
      )
    }
    const { party } = request
    const startedAt = new Date(startMs).toISOString()
    const known = validateInferenceVendor(party)
    const vendor = known.ok ? known.value : null
    let model: string | null = null
    let rules = basis()
    const decided = () => clear(rules, request)
    let cleared = decided()

    const record = (
      outcome: string,
      rest: Partial<CallRecord> = {}
    ): number => {
      const row: CallRecord = {
        kind: "ask.answer",
        // A name that is no reader's could say anything.
        party: isModelParty(party) ? party : "unknown",
        rules: cleared.rules,
        items: request.items.length,
        hidden: cleared.ok ? cleared.hidden : 0,
        vendor,
        model,
        requestSha256,
        replySha256: null,
        inputTokens: null,
        outputTokens: null,
        startedAt,
        durationMs: Math.max(0, now() - startMs),
        outcome,
        headroom: "off",
        headroomRetrievals: 0,
        startedSeq: null,
        ...rest,
      }
      const seq = writeRecord(db, row)
      const [status = "ok", reason = null] = outcome.split(":")
      options.log(
        "inference.remote",
        {
          target: row.party,
          items: row.items,
          status,
          reason,
          headroom: row.headroom,
          ms: row.durationMs,
        },
        status === "refused" || status === "failed" ? "warn" : "info"
      )
      return seq
    }
    const refuse = (reason: RefusalReason): Reply => {
      record(`refused:${reason}`)
      return refusalReply(reason)
    }
    /** Core no longer waits: the owner stopped the question. What is answered then reaches nobody. */
    const gone = () => closed?.aborted === true
    const stopped = (): Reply => {
      record("refused:stopped")
      return apiError(503, "unavailable", "the question was stopped")
    }
    if (!cleared.ok) return refuse(cleared.reason)
    const limited = () =>
      !allowAttempt(rate, `to:${party}`, now(), CALLS_PER_HOUR, HOUR_MS)
    if (vendor === null) {
      if (gone()) return stopped()
      if (limited()) return refuse("rate_limited")
      const body: GateOutsideReply = {
        status: "cleared",
        system: OUTSIDE_SYSTEM,
        prompt: cleared.prompt,
        standIns: cleared.standIns,
      }
      record("cleared")
      return { status: 200, body }
    }

    if (outsideModel(db, vendor) === undefined) return refuse("no_model")
    if (limited()) return refuse("rate_limited")
    let key: string | undefined
    try {
      key = await untilAborted(options.vendorKey(vendor), ended)
    } catch {
      key = undefined
    }

    // Nothing below waits for anything until the request has left.
    if (gone()) return stopped()
    if (over.aborted) return refuse("timeout")
    if (key === undefined) return refuse("no_key")
    const latest = basis()
    if (latest.hash !== rules.hash) {
      rules = latest
      cleared = decided()
      if (!cleared.ok) return refuse(cleared.reason)
    }
    const chosen = outsideModel(db, vendor)
    if (chosen === undefined) return refuse("no_model")
    model = chosen
    const { prompt, standIns } = cleared
    let startedSeq: number
    try {
      startedSeq = record("started")
    } catch {
      return apiError(
        503,
        "unavailable",
        "the call could not be written down, so nothing was sent"
      )
    }
    const outcome = await callVendor(
      vendorRequest(
        vendor,
        chosen,
        { system: OUTSIDE_SYSTEM, prompt, maxTokens: OUTSIDE_ANSWER_TOKENS },
        key
      ),
      [OUTSIDE_SYSTEM, prompt],
      {
        fetch: options.fetch ?? fetch,
        tryMs: limits.tryMs,
        signal: ended,
        headroom: options.headroom,
        maySendAgain: () => basis().hash === rules.hash,
      }
    )
    // A call that the owner ended says nothing of the vendor.
    const { result } = outcome
    if (result.ok || (result.reason !== "not_open" && !gone()))
      options.onVendor?.(
        vendor,
        result.ok ? "ok" : (result.owner ?? "failed"),
        outcome.headroom
      )
    const end = {
      startedSeq,
      headroom: outcome.headroom,
      headroomRetrievals: outcome.retrievals,
    }
    if (!outcome.result.ok) {
      const { reason } = outcome.result
      record(`failed:${gone() ? "stopped" : reason}`, end)
      return failureReply(reason)
    }
    const { inputTokens, outputTokens, cutShort } = outcome.result.reply
    const text = outcome.text ?? outcome.result.reply.text
    const body: GateOutsideReply = {
      status: "answered",
      text,
      model: chosen,
      ...(cutShort ? { cutShort: true as const } : {}),
      standIns,
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
    }
    if (!validateGateOutsideReply(body).ok) {
      record("failed:invalid_reply", end)
      return failureReply("invalid_reply")
    }
    record("ok", {
      ...end,
      replySha256: createHash("sha256").update(text, "utf8").digest("hex"),
      inputTokens: inputTokens ?? null,
      outputTokens: outputTokens ?? null,
    })
    return { status: 200, body }
  }
}
