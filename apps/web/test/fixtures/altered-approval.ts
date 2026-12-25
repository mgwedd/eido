// Synthetic fixtures for a change altered after its approval. Imported by tests only.
import type { GateAlteredApproval } from "@eido/schemas"

export const ALTERED_ID = "0b6f4c1e-8a2d-4f63-9e51-3c7d2a9b1f41"
export const NEXT_ID = "0b6f4c1e-8a2d-4f63-9e51-3c7d2a9b1f42"

export const emailPayload = (
  price: string,
  to = "office@marina.example.invalid"
): string =>
  JSON.stringify({
    args: {
      body: `Hi there,\n\nSlip 22 is fine at ${price} a month.\n\nSam`,
      subject: "Slip 22",
      to: [to],
    },
    connector: "gmail",
    kind: "email.send",
  })

export const altered = (
  patch: Partial<GateAlteredApproval> = {}
): GateAlteredApproval => ({
  id: ALTERED_ID,
  kind: "email.send",
  approvedAt: "2026-10-16T08:00:00.000Z",
  stoppedAt: "2026-10-16T08:05:00.000Z",
  approved: { payload: emailPayload("$412.80"), cut: false },
  became: { payload: emailPayload("$912.80"), cut: false },
  resend: "available",
  ...patch,
})
