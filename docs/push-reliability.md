# Push delivery reliability

How the gate measures Web Push delivery to the installed PWA (#40). The seven-day device run is #622; this page is what it drives and reads.

Thresholds (decision of 2026-11-25 on #40): at least 20 sends, 95% or more delivered within 60 seconds, and no send the push service accepted that never arrives. Below that push is kept but not relied on; the queue is the record.

## What the gate records

- Every push send is audited with the push service's HTTP status in the action, which the row hash covers: `push.sent.201`, `push.failed.503`, `push.failed.error` (no answer), `push.gone.410` (the subscription is removed), and the same tails under `push.probe_`, `push.recovery_` and `push.execution_`. `refused_egress` and `unavailable` carry no status because nothing was sent.
- A probe is a push whose payload is `{v:1, probe:<id>, sentAt}` and nothing else. The gate stores one `push_probes` row per send (id, subscription, send time, outcome, status).
- The service worker logs the device time it received each probe in IndexedDB and uploads the log, with the device clock at upload, to the gate. It uploads on push, on activate and on navigation. The gate moves each receipt to its own clock by `gateNow - deviceNow` at upload, so a phone clock that is off does not change the result.

## Routes (session tier)

| Route                   | What it does                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `POST /push/probe`      | Sends one probe to every verified subscription; returns each send's id and status.   |
| `POST /push/receipts`   | The service worker's upload: `{deviceNow, receipts:[{probe, receivedAt}]}`, max 200. |
| `GET /push/reliability` | The verdict: counts and `pass`, `fail` or `insufficient`.                            |

All three are reached from the web through `/api/gate/push/...`. There is no probe control in the app: the design has none, so a run is driven with the signed-in session, 20 or more sends over seven days.

## The verdict

Only probes the push service accepted with a 2xx status count. A probe with no receipt is `missing` only when the device uploaded at least two minutes after the send; until then it is `awaitingUpload`.

- `fail`: any `missing`, or from 20 accepted sends, fewer than 95% on time.
- `insufficient`: fewer than 20 accepted sends, or any `awaitingUpload`.
- `pass`: otherwise.

## What only a real iPhone proves

Everything above is tested against a fake push service (201, 404, 410, 429, 5xx) and a fake service worker. Whether iOS actually delivers within 60 seconds, and whether it revokes a subscription over time, only shows on the installed PWA, over the seven days of #622.

## Brief

`GET /brief/latest` carries `pendingApprovals`: how many approvals wait in the gate at the time of the read, a number and no text. It is left out when the gate cannot answer. The morning brief card shows no line for it yet, because the design has no such line.
