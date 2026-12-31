// A change the gate stopped because it was altered after the owner approved it (ADR 0024): what
// it said before and after, and the two ways to settle it. Everything shown comes from the gate's
// reply; what the passkey signs is the proposal the gate makes from its own copy.
import {
  validateGateAlteredApproval,
  validateGateAlteredDiscarded,
  validateGateApiError,
  validateGatePrepareApproval,
  type GateAlteredApproval,
  type GatePrepareApproval,
} from "@eido/schemas"
import {
  verifyPayload,
  type ApprovalFailure,
  type ApprovalResult,
} from "@/lib/approval/sign"
import { queueBanner, sendsEmail } from "@/lib/exec-outcome"
import { actOf, loadsMore } from "@/lib/queue/acts"
import { buildCard, textRecipient, type CardField } from "@/lib/queue/card"
import { describeKind } from "@/lib/today"
import { tracedFetch } from "@/lib/traced-fetch"
import { shorten, wordDiff, type Piece } from "@/lib/word-diff"

const alteredUrl = (intentId: string) =>
  `/api/gate/executions/${encodeURIComponent(intentId)}/altered`

export type AlteredLoad =
  | { status: "ready"; altered: GateAlteredApproval }
  /** The gate has nothing to settle here: it was discarded, or never stopped this way. */
  | { status: "settled" }
  | { status: "unauthenticated" }
  | { status: "offline" }
  | { status: "error" }

export async function loadAltered(
  intentId: string,
  signal: AbortSignal
): Promise<AlteredLoad> {
  try {
    const response = await tracedFetch(alteredUrl(intentId), {
      cache: "no-store",
      signal,
    })
    if (response.status === 401) return { status: "unauthenticated" }
    if (response.status === 404 || response.status === 409)
      return { status: "settled" }
    if (!response.ok) return { status: "error" }
    const parsed = validateGateAlteredApproval(await response.json())
    return parsed.ok && parsed.value.id === intentId
      ? { status: "ready", altered: parsed.value }
      : { status: "error" }
  } catch (error) {
    return { status: error instanceof TypeError ? "offline" : "error" }
  }
}

/** An empty POST to one of the two routes, with the gate's refusal read when it gives one. */
async function post<T>(
  url: string,
  read: (body: unknown) => Promise<ApprovalResult<T>>
): Promise<ApprovalResult<T>> {
  const failure = (
    code: "network" | "invalid_response",
    message: string
  ): ApprovalResult<T> => ({ ok: false, error: { code, message } })
  let response: Response
  try {
    response = await tracedFetch(url, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
  } catch {
    return failure("network", "Can't reach eido. Nothing was sent.")
  }
  try {
    const body: unknown = await response.json()
    if (response.ok) return await read(body)
    const refusal = validateGateApiError(body)
    if (refusal.ok)
      return {
        ok: false,
        error: { code: refusal.value.code, message: refusal.value.message },
      }
  } catch {
    // Not JSON: the same as an answer that cannot be read.
  }
  return failure("invalid_response", "eido could not do that. Try again.")
}

/**
 * Puts the approved version up for a new approval and returns it prepared, ready to sign. It must
 * be the text that is on screen, or nothing is offered for signing. Asking again is safe: the gate
 * answers with the same proposal.
 */
export function prepareResend(
  altered: GateAlteredApproval
): Promise<ApprovalResult<GatePrepareApproval>> {
  const { approved } = altered
  return post(`${alteredUrl(altered.id)}/resend`, async (body) => {
    const parsed = validateGatePrepareApproval(body)
    const prepared = parsed.ok ? await verifyPayload(parsed.value) : undefined
    const same =
      prepared !== undefined &&
      approved !== undefined &&
      (approved.cut
        ? prepared.payload.startsWith(approved.payload)
        : prepared.payload === approved.payload)
    return same
      ? { ok: true, value: prepared }
      : {
          ok: false,
          error: {
            code: "payload_changed",
            message: "It is not what you approved. Nothing was signed.",
          },
        }
  })
}

/** Drops the change. Nothing is sent. */
export function discardAltered(
  intentId: string
): Promise<ApprovalResult<true>> {
  return post(`${alteredUrl(intentId)}/discard`, (body) => {
    const parsed = validateGateAlteredDiscarded(body)
    return Promise.resolve(
      parsed.ok && parsed.value.id === intentId
        ? { ok: true, value: true }
        : {
            ok: false,
            error: {
              code: "invalid_response",
              message:
                "eido could not say whether it was discarded. Try again.",
            },
          }
    )
  })
}

/** One changed or long field, with the words that differ marked. No label for a lone text. */
export type AlteredField = { label: string; pieces: Piece[] }

export type AlteredView = {
  title: string
  /** What it was going to, for the stopped line. */
  to: string
  /** What the owner approved: whole, since they may sign it again. */
  approved?: AlteredField[]
  /** What it became, shortened. Absent when nothing in it was altered. */
  became?: AlteredField[]
  /** "Nothing was sent.", in the words that fit what it would have done. */
  nothing: string
  /** Fields that are the same in both. */
  same: CardField[]
  /** The change is in something no card shows, such as an id. */
  hidden: boolean
  /** "$412.80 became $912.80", for a screen reader. */
  spoken: string
  /** "Send what I approved": undefined when it cannot be. */
  again?: string
  /** Why it cannot be sent, or what else to know. */
  note?: string
}

/** The most of an altered version that is drawn, over all its fields. */
export const MAX_BECAME = 4_000

const kindOf = (payload: string): string | undefined => {
  try {
    const value: unknown = JSON.parse(payload)
    return typeof value === "object" &&
      value !== null &&
      "kind" in value &&
      typeof value.kind === "string"
      ? value.kind
      : undefined
  } catch {
    return undefined
  }
}

/**
 * The fields of a payload under the kind it names itself; undefined when it cannot be read. Versions
 * are compared by their values, so a text's recipient has the signed name in its value too.
 */
function fieldsOf(payload: string): CardField[] | undefined {
  const kind = kindOf(payload)
  const card = kind === undefined ? undefined : buildCard(kind, payload)
  return card === undefined
    ? undefined
    : [
        { label: "Action", value: describeKind(kind ?? "") },
        ...card.fields.map(({ name, ...field }) => ({
          ...field,
          value: textRecipient(name, field.value),
        })),
      ]
}

const plain = (fields: readonly CardField[]): AlteredField[] =>
  fields.map(({ label, value }) => ({
    label,
    pieces: [{ text: value, changed: false }],
  }))

const sends = (kind: string) =>
  sendsEmail(kind) || kind === "messages.send" || kind.startsWith("calendar.")

const ASK_AGAIN = "Ask for it again if you still want it."

const NOTES: Readonly<
  Record<GateAlteredApproval["resend"], string | undefined>
> = {
  available: undefined,
  resent: undefined,
  no_copy: `eido has no copy of what you approved. ${ASK_AGAIN}`,
  copy_changed: `The copy of what you approved was altered too. ${ASK_AGAIN}`,
  may_have_run: "It may have gone through. Check before you ask again.",
  already_again: "It was asked for again since. Decide that one instead.",
}

/** Whether the approved version was put up again and decided, which leaves nothing to choose. */
export const decidedAgain = ({ next }: GateAlteredApproval): boolean =>
  next !== undefined && next.state !== "pending"

/**
 * Whether the approved version has more to read than this card shows before it is signed: it is too
 * long, or part of it is on a list the gate holds. It is signed among what waits.
 */
export const readFirst = ({ approved }: GateAlteredApproval): boolean =>
  approved !== undefined &&
  (approved.cut || loadsMore(kindOf(approved.payload) ?? ""))

/** Text no card can be made of, as it is. */
const raw = (payload: string, changed: boolean): AlteredField[] => [
  {
    label: "",
    pieces: shorten([{ text: payload, changed }], MAX_BECAME).pieces,
  },
]

/** What the card says and shows, from the gate's reply alone. */
export function alteredView(altered: GateAlteredApproval): AlteredView {
  const { approved, became, resend } = altered
  const kind =
    (approved === undefined ? undefined : kindOf(approved.payload)) ??
    altered.kind
  const before = approved === undefined ? undefined : fieldsOf(approved.payload)
  const after = fieldsOf(became.payload)
  const intact =
    approved?.payload === became.payload && approved.cut === became.cut
  const asked = altered.approvedAt !== undefined
  const open =
    approved !== undefined &&
    (resend === "available" || resend === "resent") &&
    !decidedAgain(altered)

  const view: AlteredView = {
    title: intact
      ? "It could not go out as you approved it"
      : asked
        ? "It changed after you approved it"
        : "It changed before it ran",
    to:
      approved !== undefined && before?.some((field) => field.label === "To")
        ? actOf(kind, approved.payload).to
        : (describeKind(kind).split(" · ")[0] ?? kind),
    nothing: sends(kind) ? "Nothing was sent." : "Nothing was changed.",
    same: [],
    hidden: false,
    spoken: "",
    ...(open
      ? {
          again: readFirst(altered)
            ? "Review it again"
            : sends(kind)
              ? "Send what I approved"
              : "Do what I approved",
        }
      : {}),
    ...(asked
      ? { note: NOTES[resend] }
      : { note: `It needed no approval. ${ASK_AGAIN}` }),
  }
  if (approved !== undefined && before === undefined) {
    // Only the start of a very long one is here, so it is reviewed where all of it can be read.
    view.approved = raw(approved.payload, false)
    view.became = raw(became.payload, true)
    return view
  }
  if (before === undefined) {
    const shown = after === undefined ? raw(became.payload, true) : plain(after)
    let room = MAX_BECAME
    view.became = shown.map((field) => {
      const { pieces } = shorten(field.pieces, Math.max(room, 0))
      room -= pieces.reduce((sum, piece) => sum + piece.text.length, 0)
      return { ...field, pieces }
    })
    return view
  }
  if (intact || after === undefined) {
    view.approved = plain(before.filter((field) => field.block))
    view.same = before.filter((field) => !field.block)
    if (!intact) view.became = raw(became.payload, true)
    return view
  }
  compare(view, before, after)
  return view
}

/** Lines the two versions up field by field, and marks the words that differ. */
function compare(
  view: AlteredView,
  before: readonly CardField[],
  after: readonly CardField[]
): void {
  // A label can come up twice, such as one line for each domain.
  const keyed = (fields: readonly CardField[]) => {
    const seen = new Map<string, number>()
    return new Map(
      fields.map((field) => {
        const nth = seen.get(field.label) ?? 0
        seen.set(field.label, nth + 1)
        return [`${field.label} ${String(nth)}`, field]
      })
    )
  }
  const [left, right] = [keyed(before), keyed(after)]
  const [approved, became]: [AlteredField[], AlteredField[]] = [[], []]
  const spoken: string[] = []
  let room = MAX_BECAME
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const [was, is] = [left.get(key), right.get(key)]
    const label = was?.label ?? is?.label ?? ""
    if (was !== undefined && was.value === is?.value && !was.block) {
      view.same.push(was)
      continue
    }
    const diff = wordDiff(was?.value ?? "", is?.value ?? "")
    approved.push({
      label,
      pieces:
        was === undefined ? [{ text: "None", changed: false }] : diff.before,
    })
    const short = shorten(diff.after, Math.max(room, 0)).pieces
    room -= short.reduce((sum, piece) => sum + piece.text.length, 0)
    became.push({
      label,
      pieces: is === undefined ? [{ text: "None", changed: true }] : short,
    })
    if (was?.value !== is?.value)
      spoken.push(
        `${label}: ${changedText(diff.before)} became ${changedText(diff.after)}.`
      )
  }
  view.approved = approved
  view.hidden = spoken.length === 0
  if (!view.hidden) view.became = became
  view.spoken = spoken.join(" ")
}

const MAX_SPOKEN = 200

function changedText(pieces: readonly Piece[]): string {
  const text = pieces
    .filter((piece) => piece.changed)
    .map((piece) => piece.text.trim())
    .join(", ")
  return text === "" ? "nothing" : text.slice(0, MAX_SPOKEN)
}

/** The one line that is left once it is settled, and whether the approved version went through. */
export type Notice = { ok: boolean; text: string }

/** What became of the resend, once it was signed. */
export function resendNotice(
  execution: Parameters<typeof queueBanner>[0],
  kind: string
): Notice {
  const banner = queueBanner(execution, kind)
  if (banner !== null) return { ok: false, text: banner.text }
  return {
    ok: true,
    text: sends(kind) ? "Sent as you approved it." : "Done as you approved it.",
  }
}

/** Why nothing happened, in words for the owner; the rest of the codes say it themselves. */
const FAILURES: Partial<Record<ApprovalFailure["code"], string>> = {
  cancelled: "Not approved. It still waits for you.",
  forbidden: "eido's rules do not allow this now. Nothing was sent.",
  verification_failed: "Your approval was refused. Nothing was sent.",
  already_decided: "It changed meanwhile. Nothing was sent.",
  unavailable: "eido could not put it up again. Nothing was sent.",
}

export const failureText = ({ code, message }: ApprovalFailure): string =>
  FAILURES[code] ?? message

/** For one that was settled before this, or elsewhere. */
export const settledNotice = (altered?: GateAlteredApproval): Notice =>
  altered?.next?.state === "executed"
    ? resendNotice("executed", altered.kind)
    : { ok: false, text: "This one is settled." }
