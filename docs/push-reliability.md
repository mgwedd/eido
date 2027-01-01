# Push delivery reliability

How the gate measures Web Push delivery to the installed PWA (#40). The seven-day device run is #622; this page is what it drives and reads.

Thresholds (decision of 2026-11-25 on #40): at least 20 sends, 95% or more delivered within 60 seconds, and no send the push service accepted that never arrives. Below that push is kept but not relied on; the queue is the record.

## What the gate records

- Every push send is audited with the push service's HTTP status in the action, which the row hash covers: `push.sent.201`, `push.failed.503`, `push.failed.error` (no answer), `push.gone.410` (the subscription is removed), and the same tails under `push.probe_`, `push.recovery_`, `push.execution_`, `push.connector_`, `push.routine_result_` and `push.routine_not_run_`. `refused_egress` and `unavailable` carry no status because nothing was sent.
- A probe is a push whose payload is `{v:1, probe:<id>, sentAt}` and nothing else. The gate stores one `push_probes` row per send (id, subscription, send time, outcome, status).
- The service worker logs the device time it received each probe in IndexedDB and uploads the log, with the device clock at upload, to the gate. It uploads on push, on activate and on navigation. The gate moves each receipt to its own clock by `gateNow - deviceNow` at upload, so a phone clock that is off does not change the result.

## What is pushed, and when

| Event                                                                      | Payload                                         | Opens                |
| -------------------------------------------------------------------------- | ----------------------------------------------- | -------------------- |
| Approvals wait                                                             | `{v:1, pending:<n>}`                            | `/?open=waiting`     |
| A write did not run                                                        | `{v:1, execution:<refused, failed or unknown>}` | `/?open=done`        |
| A connector stopped until the owner acts                                   | `{v:1, connector:"stopped"}`                    | `/?open=connections` |
| A routine has something to show                                            | `{v:1, routine:"result"}`                       | `/?open=routines`    |
| A step of a routine did not run, or more came in a day than it may run for | `{v:1, routine:"not_run"}`                      | `/?open=routines`    |
| A passkey recovery started                                                 | `{v:1, recovery:"started"}`                     | `/unlock`            |
| Probe                                                                      | `{v:1, probe:<id>, sentAt}`                     | `/?open=waiting`     |

In the iPhone app the same events open the matching card: the approval, What eido did, Connections or Recovery.

- Waiting approvals are pushed at most once a minute, however many arrive. A suggestion that Eido makes by itself waits in the queue and sends no push; only something you, a task of yours or an assistant asked for does.
- A write that did not run is pushed at once for a decision or a retry, and once for a whole batch. For writes that run without asking it is pushed at once, then at most once a minute, unless a later one ended worse.
- A connector is pushed when a refused credential or permission turns it off, at most once a minute (one refused Google grant stops several). A failure that heals by itself (a breaker opening, a rate limit, a signed-out Mac session) is never pushed. Neither is the refusal of a credential the owner is entering at that moment: its page says so.
- A routine's alert says no more than that, and neither kind is pushed more than once a minute.
- An alert may wait 12 hours at the push service (`ttl: 43200`) for a phone with no signal. A probe waits 60 seconds, because that is what it measures.
- An alert carries a `Topic`, so while the phone is away a newer alert replaces an undelivered one of its type. The push service reads that header: it is an HMAC of the type under the subscription's own secret, so it names nothing. A probe has none.
- On the phone each type has one notification tag, so a new alert takes the place of the last. The pending count also goes on the app's icon. When the app next counts the queue it corrects the icon, and once nothing waits it clears it and closes the queue's old alerts.
- Every Web Push message has the same length (its text is padded to 1,024 bytes before it is encrypted), so the push service cannot tell one kind of alert from another by its size.
- An alert that no push service took, because the Mac was offline or the service answered 429 or 5xx, is sent again after 1, 2 and 5 minutes and then every 15 minutes, with the same payload. Every try is audited. It does not hold back a newer alert. One alert of each type waits like this: the one that needs the owner most, or else the newest.
  - Waiting approvals are counted again for each try, and the retry stops when nothing waits. It is stored, so it survives a restart of the gate.
  - The others are kept in memory and dropped after 12 hours, as the push service would.
  - An alert that one device got is not sent again for another, and neither is one that was refused for good (any other 4xx, a missing key, a refused host). A probe is never sent again.

## Routes (session tier)

| Route                   | What it does                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `POST /push/probe`      | Sends one probe to every verified subscription; returns each send's id and status.   |
| `POST /push/receipts`   | The service worker's upload: `{deviceNow, receipts:[{probe, receivedAt}]}`, max 200. |
| `GET /push/reliability` | The verdict: counts and `pass`, `fail` or `insufficient`.                            |

All three are reached from the web through `/api/gate/push/...`. "Send a test alert" in Look, alerts and shortcuts sends one probe, so each press also counts here. A run is driven with the signed-in session, 20 or more sends over seven days.

## The verdict

Only probes the push service accepted with a 2xx status count. A probe with no receipt is `missing` only when the device uploaded at least two minutes after the send; until then it is `awaitingUpload`.

- `fail`: any `missing`, or from 20 accepted sends, fewer than 95% on time.
- `insufficient`: fewer than 20 accepted sends, or any `awaitingUpload`.
- `pass`: otherwise.

## What only a real iPhone proves

Everything above is tested against a fake push service (201, 404, 410, 429, 5xx) and a fake service worker. Whether iOS actually delivers within 60 seconds, and whether it revokes a subscription over time, only shows on the installed PWA, over the seven days of #622.

## Native app push (APNs)

The native iOS app (#1169) gets the push events of the table above, except the probe, through APNs (#1176). The sender is `packages/gate/src/internal/push-apns.ts`; it uses `node:http2` to the one APNs host the `EIDO_APNS_ENVIRONMENT` setting names, signs a provider token with the `.p8` key from the vault, and shares the notifier's expiry rule (`apns-expiration` is 12 hours from the send, the same as Web Push's `ttl`; `apns-collapse-id` is the category, so the phone keeps one notification of each) and its audit trail.

- A device registers its token with `POST /push/apns` (session tier, so it needs the device's `eido_gate_session`). Tokens are stored per device. Revoking the device removes its tokens, and a 410, or a 400 with `BadDeviceToken`, from APNs removes the token (audited as `push.apns_removed`).
- A device removes its own token with `POST /push/apns/remove` (#1199), which the app calls when you remove this iPhone or the gate says it was revoked, and not when it locks. The route is session tier and takes the body `{}`: it removes the live tokens of the session's own device credential and nothing else, so it cannot name a token or reach another device (a body with any field is a 400). It answers `{removed: n}`; a second call removes nothing and answers `{removed: 0}`. Each removal is audited as `push.apns_removed` with the reason `unregistered`, by the approver, never with the token. It works whether or not APNs is configured.
- The payload is `{aps:{alert:{loc-key}, category, mutable-content}, v:1, category, id}`: a category and an opaque id, no count, no intent, no text. For a pending approval the id is the newest pending approval's id (#1199), a random UUID the gate made, so a tap opens that approval even when several wait; for the other events it is a fresh event id. The app opens and asks the gate what is waiting.
- Audit: one row per token per event, `push.apns_<event>_<outcome>.<status>` with the event `pending`, `recovery`, `execution` or `connector`: `push.apns_pending_sent.200`, `push.apns_pending_failed.503`, `push.apns_recovery_failed.error` (no answer), `push.apns_execution_gone.410` and `push.apns_pending_gone.400` (BadDeviceToken; the token is removed). `unavailable` carries no status because nothing was sent. The row names the token by its row id and holds a hash of the category and APNs `reason`; never a token, a payload or the provider key.
- A 429, a 5xx or no answer is audited, and the alert is sent again as described above when no other device got it. A 403 with `ExpiredProviderToken` drops the cached provider token so the next send signs a new one.
- There are no probes. The probe receipt comes from a service worker, which the native app does not have, so the seven-day verdict above measures Web Push only.

Guaranteed, because it is tested against a fake APNs HTTP/2 server (200, 400 BadDeviceToken, 410, 429, 5xx, 403 ExpiredProviderToken, no answer): the request line, headers and payload, that only the configured host and the vault key are used, that dead tokens are removed, that a revoked device and a device that removed its token are never sent to, and that no key or payload is logged. Only a real device shows whether Apple accepts the team id, key id and topic, whether `production` and `development` tokens match the build, and whether iOS delivers the notification, and when. That is unverified until the app runs on a phone.

## Brief

`GET /brief/latest` carries `pendingApprovals`: how many approvals wait in the gate at the time of the read, a number and no text. It is left out when the gate cannot answer. The morning brief card shows no line for it yet, because the design has no such line.
