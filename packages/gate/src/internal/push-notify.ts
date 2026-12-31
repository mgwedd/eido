import { createHmac, randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type {
  AccessArea,
  GatePushOutcome,
  GateRoutineAlertRequest,
} from "@eido/schemas"
import { apnsTokens, removeApnsToken } from "./apns-tokens"
import type { ApnsToken } from "./apns-tokens"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import { apnsPayload } from "./push-apns"
import type { ApnsCategory, ApnsSender } from "./push-apns"
import { encryptPush, vapidAuthorization } from "./push-crypto"
import {
  pushEgressAllowed,
  pushSubscriptions,
  removePushSubscription,
} from "./push-subscriptions"
import { recordProbe } from "./push-reliability"
import { atomically } from "./transaction"

/** One probe's send: its id, the subscription it went to and how it ended. */
export type ProbeSend = { id: string; subscriptionId: string } & Delivery

export type PushClock = () => number
export type PushOptions = {
  db: DatabaseSync
  privateKey: () => Promise<string | undefined>
  subject: string
  fetch: typeof fetch
  now?: PushClock
  windowMs?: number
  /**
   * The native app's APNs sender (#1176). When set, every event that goes to a Web Push
   * subscription also goes to each registered device token, under the same window, expiry and
   * retry rules. APNs sends no probes: a probe's receipt comes from a service worker.
   */
  apns?: ApnsSender
  /** Told what each alert came to, when there was a device to send it to. */
  onAlert?: (result: AlertResult) => void
  /** Told whether Apple took the key an alert to the native app was signed with. */
  onApnsKey?: (accepted: boolean) => void
}

/** A probe measures delivery within 60 seconds (#40), so the push service drops a later one. */
const PROBE_TTL_SECONDS = 60
/** An alert waits at the push service this long for a phone with no signal or no power. */
const ALERT_TTL_SECONDS = 12 * 60 * 60
/**
 * How long to wait before an alert that reached no push service is sent again, by how often it
 * was tried; the last one repeats. The Mac is usually offline then: on a plane, or just awake.
 */
const RETRY_MS = [60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000] as const

function retryDelay(tries: number): number {
  return RETRY_MS[Math.min(tries, RETRY_MS.length - 1)] ?? 15 * 60_000
}

/** What an alert is about. A newer alert of one type replaces an undelivered older one. */
type AlertType =
  | "pending"
  | "recovery"
  | "execution"
  | "connector"
  | "changes"
  // Apart, so that a result never takes the place of a step that did not run.
  | "routine_result"
  | "routine_not_run"

const APNS_CATEGORY: Readonly<Record<AlertType, ApnsCategory>> = {
  pending: "approval_waiting",
  recovery: "recovery_started",
  execution: "execution_not_run",
  connector: "connector_stopped",
  routine_result: "routine_result",
  routine_not_run: "routine_not_run",
  changes: "many_changes",
}

/**
 * The Web Push `Topic` (RFC 8030, at most 32 base64url characters) for one alert type. The push
 * service reads it, so it is keyed with the subscription's own secret and says nothing there.
 */
function pushTopic(type: AlertType, auth: string): string {
  return createHmac("sha256", auth)
    .update(type)
    .digest("base64url")
    .slice(0, 32)
}

/** The only wire payload. Callers cannot pass an intent or its contents. */
export function pushPayload(pending: number): string {
  if (!Number.isSafeInteger(pending) || pending < 0)
    throw new Error("invalid pending count")
  return JSON.stringify({ v: 1, pending })
}

/** The recovery alert's only wire payload: that a recovery started, and nothing about it. */
export function recoveryPayload(): string {
  return JSON.stringify({ v: 1, recovery: "started" })
}

/**
 * The measurement probe's only wire payload (#40): a fresh id the device's service worker logs,
 * and the gate's send time. It names no intent and carries no count, so it holds nothing to hide.
 */
export function probePayload(id: string, sentAt: number): string {
  if (id.length === 0 || id.length > 64 || !Number.isSafeInteger(sentAt))
    throw new Error("invalid probe")
  return JSON.stringify({ v: 1, probe: id, sentAt })
}

/** How an approved write ended when it did not run (#913); the same names as the execution reply. */
export type ExecutionNotRun = "refused" | "failed" | "unknown"

/**
 * The execution alert's only wire payload: that an approved write did not run, and how. It names
 * no intent, kind or content, so the phone cannot show anything beyond the outcome.
 */
export function executionPayload(outcome: ExecutionNotRun): string {
  return JSON.stringify({ v: 1, execution: outcome })
}

/** Which outcome the owner most needs to hear about, when one alert stands for several writes. */
const NEED: Readonly<Record<ExecutionNotRun, number>> = {
  refused: 1,
  failed: 2,
  unknown: 3,
}

/** The outcome one alert names for several writes: the one that most needs the owner, if any. */
export function worstOutcome(
  outcomes: Iterable<ExecutionNotRun>
): ExecutionNotRun | undefined {
  return [...outcomes].sort((a, b) => NEED[b] - NEED[a])[0]
}

/**
 * The stopped connector alert's only wire payload: that one stopped until the owner acts. It
 * names no connector; the page it opens does.
 */
export function connectorStoppedPayload(): string {
  return JSON.stringify({ v: 1, connector: "stopped" })
}

/** What an alert about a routine says (ADR 0028), and all it says. */
export type RoutineAlert = GateRoutineAlertRequest["about"]

/**
 * A routine alert's only wire payload: that a run has something to show, or did not do a step. It
 * names no routine.
 */
export function routinePayload(about: Exclude<RoutineAlert, "more">): string {
  return JSON.stringify({ v: 1, routine: about })
}

/** So many changes nobody was asked about, in one run, are worth an alert. */
export const MANY = 100

export type ManyChanges = {
  party: string
  /** Where all of them were made, when that is one area. */
  area?: AccessArea
  /** The run, as `GET /audit` names it. */
  run: string
}

/**
 * The alert about many changes in one run: who made them, how many, in which area if it is one, and
 * the run's opaque id, which the page it opens looks up. Never what was changed.
 */
function manyChangesPayload({ party, area, run }: ManyChanges): string {
  return JSON.stringify({
    v: 1,
    changes: MANY,
    party,
    ...(area === undefined ? {} : { area }),
    run,
  })
}

/** What one send came to. `status` is the push service's HTTP status, when it answered. */
export type Delivery = {
  outcome: "refused_egress" | "unavailable" | "gone" | "sent" | "failed"
  status?: number
}

/** Whether the same send may work later: no answer, a busy push service, or one in trouble. */
function mayWorkLater(delivery: Delivery): boolean {
  return (
    delivery.outcome === "failed" &&
    (delivery.status === undefined ||
      delivery.status === 429 ||
      delivery.status >= 500)
  )
}

/** What one alert came to: a push service took it, none did but one may later, or none will. */
export type AlertResult = "taken" | "later" | "nobody"

/**
 * The audit action's tail for a send: the outcome, then the push service's status ("error" when
 * it did not answer). The row hash covers it, so the status cannot be edited afterwards, and a
 * reader of the log sees it without the payload (#40).
 */
export function deliveryAction(delivery: Delivery): GatePushOutcome {
  if (
    delivery.outcome === "refused_egress" ||
    delivery.outcome === "unavailable"
  )
    return delivery.outcome
  return `${delivery.outcome}.${delivery.status ?? "error"}`
}

function pendingCount(db: DatabaseSync): number {
  const row = db
    .prepare("SELECT count(*) AS count FROM intents WHERE state = 'pending'")
    .get()
  return Number(row?.["count"] ?? 0)
}

/**
 * The id of the newest pending intent: the native push names it so a tap opens that approval
 * (#1199). Intent ids are gate-made random UUIDs, so the id says nothing about the intent.
 */
function newestPendingId(db: DatabaseSync): string | undefined {
  const row = db
    .prepare(
      "SELECT id FROM intents WHERE state = 'pending' ORDER BY created_at DESC, id DESC LIMIT 1"
    )
    .get()
  return row === undefined ? undefined : String(row["id"])
}

/** Durable window: a restart resumes a scheduled push, and no pending intent body is stored. */
export function createPushNotifier(options: PushOptions) {
  const now = options.now ?? Date.now
  const windowMs = options.windowMs ?? 60_000
  if (!Number.isSafeInteger(windowMs) || windowMs < 1)
    throw new Error("invalid push window")
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  let sending = false
  // The last alert of each type that is sent once per window, however many events ask for it.
  const lastAlert = new Map<AlertType, { at: number; need: number }>()
  // The one alert of each type that reached no push service and is sent again until one takes it.
  // Waiting approvals are not here: `push_state` holds theirs, so it also survives a restart.
  type Undelivered = {
    need: number
    until: number
    tries: number
    send: () => Promise<AlertResult>
    timer?: ReturnType<typeof setTimeout>
  }
  const undelivered = new Map<AlertType, Undelivered>()
  // How often in a row the waiting approvals' push reached no push service.
  let pendingTries = 0

  function dueAt(): number | undefined {
    const value = options.db
      .prepare("SELECT due_at FROM push_state WHERE singleton = 1")
      .get()?.["due_at"]
    return typeof value === "number" ? value : undefined
  }

  function schedule(): void {
    if (timer !== undefined) clearTimeout(timer)
    if (closed) return
    const due = dueAt()
    if (due === undefined) return
    timer = setTimeout(
      () => {
        void flushDue().catch(() => undefined)
      },
      Math.max(0, due - now())
    )
    timer.unref()
  }

  function setDue(at: number): void {
    options.db
      .prepare("UPDATE push_state SET due_at = ? WHERE singleton = 1")
      .run(at)
  }

  function notifyPending(): void {
    if (closed) return
    atomically(options.db, () => {
      const row = options.db
        .prepare(
          "SELECT due_at, last_attempt_at FROM push_state WHERE singleton = 1"
        )
        .get()
      if (row === undefined) return
      const due = typeof row["due_at"] === "number" ? row["due_at"] : undefined
      const last =
        typeof row["last_attempt_at"] === "number" ? row["last_attempt_at"] : 0
      const next = Math.max(now() + windowMs, last + windowMs)
      // A push already due sooner covers this one too; a later one is a retry, which it overtakes.
      if (due !== undefined && due <= next) return
      setDue(next)
    })
    schedule()
  }

  async function deliver(
    subscription: ReturnType<typeof pushSubscriptions>[number],
    payload: string,
    key: string | undefined,
    current: number,
    wait: { ttlSeconds: number; topic?: string },
    record: (action: GatePushOutcome) => void
  ): Promise<Delivery> {
    const finish = (delivery: Delivery): Delivery => {
      record(deliveryAction(delivery))
      return delivery
    }
    if (!pushEgressAllowed(options.db, subscription))
      return finish({ outcome: "refused_egress" })
    if (key === undefined) return finish({ outcome: "unavailable" })
    try {
      const wire = encryptPush(
        Buffer.from(payload),
        subscription.p256dh,
        subscription.auth
      )
      const response = await options.fetch(subscription.endpoint, {
        method: "POST",
        redirect: "manual",
        headers: {
          authorization: vapidAuthorization(
            subscription.endpoint,
            key,
            options.subject,
            current
          ),
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          "content-length": String(wire.length),
          ttl: String(wait.ttlSeconds),
          ...(wait.topic === undefined ? {} : { topic: wait.topic }),
        },
        body: new Uint8Array(wire),
      })
      if (response.status === 404 || response.status === 410) {
        removePushSubscription(options.db, subscription.id, "system")
        return finish({ outcome: "gone", status: response.status })
      }
      return finish({
        outcome: response.ok ? "sent" : "failed",
        status: response.status,
      })
    } catch {
      return finish({ outcome: "failed" })
    }
  }

  /**
   * Sends one event to one APNs device token. A 410, or a 400 `BadDeviceToken`, removes the
   * token (audited, `system`); any other answer or none is `failed`, as for Web Push. The payload is the id-and-category one and never anything else: `id`
   * is the pending approval's id for `approval_waiting`, the run's for `many_changes`, a fresh one
   * for the other events.
   */
  async function deliverApns(
    target: ApnsToken,
    category: ApnsCategory,
    id: string,
    current: number,
    event: AlertType
  ): Promise<Delivery> {
    const apns = options.apns
    if (apns === undefined) return { outcome: "unavailable" }
    const sent = await apns.send(
      target.token,
      apnsPayload(category, id),
      Math.floor(current / 1000) + ALERT_TTL_SECONDS,
      category
    )
    let delivery: Delivery
    let reason: string | undefined
    if (sent.kind === "unavailable") delivery = { outcome: "unavailable" }
    else if (sent.kind === "failed") delivery = { outcome: "failed" }
    else {
      const { status } = sent.response
      reason = sent.response.reason
      options.onApnsKey?.(status !== 403)
      if (status === 410 || (status === 400 && reason === "BadDeviceToken")) {
        removeApnsToken(
          options.db,
          target.id,
          status === 410 ? "apns_gone" : "bad_device_token"
        )
        delivery = { outcome: "gone", status }
      } else delivery = { outcome: status === 200 ? "sent" : "failed", status }
    }
    append(options.db, {
      actor: "system",
      action: `push.apns_${event}_${deliveryAction(delivery)}`,
      target: target.id,
      detailHash: payloadHash({
        tokenId: target.id,
        category,
        ...(reason === undefined ? {} : { reason }),
      }),
    })
    return delivery
  }

  /**
   * Sends one alert to every verified subscription and every device token. `detail` is what the
   * payload says, hashed into each Web Push audit row.
   */
  async function alert(
    type: AlertType,
    payload: string,
    detail: Record<string, string | number>,
    apnsId: string = randomUUID()
  ): Promise<AlertResult> {
    if (closed) return "nobody"
    const current = now()
    const deliveries: Delivery[] = []
    const subscriptions = pushSubscriptions(options.db)
    if (subscriptions.length > 0) {
      const key = await options.privateKey()
      const prefix = type === "pending" ? "push." : (`push.${type}_` as const)
      for (const subscription of subscriptions)
        deliveries.push(
          await deliver(
            subscription,
            payload,
            key,
            current,
            {
              ttlSeconds: ALERT_TTL_SECONDS,
              topic: pushTopic(type, subscription.auth),
            },
            (action) =>
              append(options.db, {
                actor: "system",
                action: `${prefix}${action}`,
                target: subscription.id,
                detailHash: payloadHash({
                  subscriptionId: subscription.id,
                  ...detail,
                }),
              })
          )
        )
    }
    if (options.apns !== undefined)
      for (const target of apnsTokens(options.db))
        deliveries.push(
          await deliverApns(target, APNS_CATEGORY[type], apnsId, current, type)
        )
    const result = deliveries.some((delivery) => delivery.outcome === "sent")
      ? "taken"
      : deliveries.some(mayWorkLater)
        ? "later"
        : "nobody"
    if (deliveries.length > 0) options.onAlert?.(result)
    return result
  }

  /**
   * Sends an alert, and when it reached no push service but may later, again after a while, for
   * as long as a push service would have kept it for the phone. One of each type waits: the one
   * that needs the owner most, then the newest, as on the phone. Answers whether it was taken.
   */
  async function alertUntilTaken(
    type: AlertType,
    need: number,
    send: () => Promise<AlertResult>
  ): Promise<boolean> {
    const result = await send()
    const held = undelivered.get(type)
    if (result === "nobody" || (held !== undefined && held.need > need))
      return result === "taken"
    clearTimeout(held?.timer)
    undelivered.delete(type)
    if (result === "later" && !closed) {
      const next: Undelivered = {
        need,
        until: now() + ALERT_TTL_SECONDS * 1000,
        tries: 0,
        send,
      }
      undelivered.set(type, next)
      sendLater(type, next)
    }
    return result === "taken"
  }

  function sendLater(type: AlertType, held: Undelivered): void {
    held.timer = setTimeout(() => {
      void (async () => {
        const result =
          now() < held.until
            ? await held.send().catch(() => "later" as const)
            : "nobody"
        if (closed || undelivered.get(type) !== held) return
        if (result === "later") sendLater(type, held)
        else undelivered.delete(type)
      })()
    }, retryDelay(held.tries++))
    held.timer.unref()
  }

  /**
   * Sends an alert at once, then no other of its type until the window has passed, unless the
   * new one needs the owner more. An alert no push service took does not hold back the next.
   */
  async function alertOncePerWindow(
    type: AlertType,
    need: number,
    send: () => Promise<boolean>
  ): Promise<void> {
    const at = now()
    const last = lastAlert.get(type)
    if (
      last !== undefined &&
      Math.abs(at - last.at) < windowMs &&
      need <= last.need
    )
      return
    const mark = { at, need }
    lastAlert.set(type, mark)
    let taken = false
    try {
      taken = await send()
    } finally {
      if (!taken && lastAlert.get(type) === mark) lastAlert.delete(type)
    }
  }

  /**
   * Alerts the owner at once that a passkey recovery started (issue 682). Not coalesced: the
   * owner must see it inside the delay. The payload says only that, never why.
   */
  async function notifyRecovery(): Promise<void> {
    await alertUntilTaken("recovery", 0, () =>
      alert("recovery", recoveryPayload(), { recovery: "started" })
    )
  }

  const alertExecution = (outcome: ExecutionNotRun): Promise<boolean> =>
    alertUntilTaken("execution", NEED[outcome], () =>
      alert("execution", executionPayload(outcome), { execution: outcome })
    )

  /**
   * Alerts the owner at once that a write they approved did not run (#952). Not coalesced: the
   * owner decides what to do next. The payload names the outcome and nothing else.
   */
  async function notifyExecution(outcome: ExecutionNotRun): Promise<void> {
    await alertExecution(outcome)
  }

  /**
   * Alerts the owner that a write which runs without asking did not run. An outage can stop many
   * in a row, so one alert stands for all of them within the window.
   */
  async function notifyUnaskedExecution(
    outcome: ExecutionNotRun
  ): Promise<void> {
    await alertOncePerWindow("execution", NEED[outcome], () =>
      alertExecution(outcome)
    )
  }

  /**
   * Alerts the owner that a connector stopped until they act. One refused Google grant stops
   * several connectors together, and the page the alert opens shows them all.
   */
  async function notifyConnectorStopped(): Promise<void> {
    await alertOncePerWindow("connector", 0, () =>
      alertUntilTaken("connector", 0, () =>
        alert("connector", connectorStoppedPayload(), { connector: "stopped" })
      )
    )
  }

  /**
   * Alerts the owner that a run of a routine has something to show, or did not do a step. Runs that
   * come together share one alert, and a card shows each of them. That more came than a routine may
   * run for says the same as a step that did not run.
   */
  async function notifyRoutine(alerts: RoutineAlert): Promise<void> {
    const about = alerts === "more" ? "not_run" : alerts
    const type = `routine_${about}` as const
    await alertOncePerWindow(type, 0, () =>
      alertUntilTaken(type, 0, () =>
        alert(type, routinePayload(about), { routine: about })
      )
    )
  }

  /**
   * Alerts the owner that a party changed very much without asking. The caller says so once for
   * each run (`manyChanges`), so nothing is held back here.
   */
  async function notifyManyChanges(change: ManyChanges): Promise<void> {
    await alertUntilTaken("changes", 0, () =>
      alert("changes", manyChangesPayload(change), { ...change }, change.run)
    )
  }

  /**
   * Sends every verified subscription one measurement probe (#40): a fresh id and the send time,
   * nothing else. Each send is audited with the push service's status, and stored with its id so
   * the device's receipt for it can be matched when it uploads. Not coalesced.
   */
  async function probe(): Promise<ProbeSend[]> {
    if (closed) return []
    const subscriptions = pushSubscriptions(options.db)
    if (subscriptions.length === 0) return []
    const key = await options.privateKey()
    const current = now()
    const sends: ProbeSend[] = []
    for (const subscription of subscriptions) {
      const id = randomUUID()
      const delivery = await deliver(
        subscription,
        probePayload(id, current),
        key,
        current,
        { ttlSeconds: PROBE_TTL_SECONDS },
        (action) =>
          append(options.db, {
            actor: "system",
            action: `push.probe_${action}`,
            target: subscription.id,
            detailHash: payloadHash({
              subscriptionId: subscription.id,
              probe: id,
            }),
          })
      )
      recordProbe(options.db, {
        id,
        subscriptionId: subscription.id,
        sentAt: current,
        outcome: delivery.outcome,
        status: delivery.status,
      })
      sends.push({ id, subscriptionId: subscription.id, ...delivery })
    }
    return sends
  }

  async function flushDue(): Promise<boolean> {
    if (closed || sending) return false
    const current = now()
    const claimed = atomically(options.db, () => {
      const due = dueAt()
      if (due === undefined || due > current) return false
      options.db
        .prepare(
          "UPDATE push_state SET due_at = NULL, last_attempt_at = ? WHERE singleton = 1"
        )
        .run(current)
      return true
    })
    if (!claimed) return false
    sending = true
    try {
      const count = pendingCount(options.db)
      const result =
        count === 0
          ? "nobody"
          : await alert(
              "pending",
              pushPayload(count),
              { pending: count },
              newestPendingId(options.db)
            )
      if (result !== "later") pendingTries = 0
      else if (dueAt() === undefined)
        // Sent again with the count of that moment, or not at all when nothing waits any more.
        setDue(now() + Math.max(windowMs, retryDelay(pendingTries++)))
      return true
    } finally {
      sending = false
      schedule()
    }
  }

  schedule()
  return {
    notifyPending,
    notifyRecovery,
    notifyExecution,
    notifyUnaskedExecution,
    notifyConnectorStopped,
    notifyRoutine,
    notifyManyChanges,
    probe,
    flushDue,
    close: () => {
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      for (const held of undelivered.values()) clearTimeout(held.timer)
      undelivered.clear()
      options.apns?.close()
    },
  }
}
