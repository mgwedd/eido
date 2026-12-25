import type { CoreApiEntityList, CoreApiObligationList } from "@eido/schemas"

export type Obligation = CoreApiObligationList["obligations"][number]

/** A Thursday. */
export const NOW = new Date(2026, 9, 22, 12)

export const PERSONAL = {
  id: "11111111-1111-1111-1111-111111111111",
  name: "Personal",
  tag: "personal",
} as const
export const PROPERTY = {
  id: "22222222-2222-2222-2222-222222222222",
  name: "Property",
  tag: "property",
} as const

export const businesses: CoreApiEntityList = {
  entities: [
    { ...PERSONAL, kind: "personal", createdAt: "2026-01-01T00:00:00.000Z" },
    { ...PROPERTY, kind: "property", createdAt: "2026-01-01T00:00:00.000Z" },
  ],
}

export const DOC = "a".repeat(64)

/** An open bill of $412.80 due on the Monday after `NOW`; override what the test is about. */
export const bill = (
  id: number,
  over: Partial<Obligation> = {}
): Obligation => ({
  id,
  action: `Bill ${String(id)}`,
  party: "Harbor Marina",
  dueAt: "2026-10-26",
  status: "open",
  direction: null,
  entity: PROPERTY,
  source: {
    documentId: DOC,
    span: { start: 10, end: 50 },
    title: "Slip statement",
  },
  amount: { amountCents: 41_280, currency: "USD" },
  ...over,
})

/** A reply the owner owes for a mail that came four days before `NOW`. */
export const reply = (
  id: number,
  over: Partial<Obligation> = {}
): Obligation => ({
  ...bill(id),
  action: "Reply to Kai Mercer: Dinner on Sunday",
  party: "Kai Mercer",
  dueAt: "2026-10-20",
  direction: "owed",
  amount: undefined,
  source: {
    documentId: DOC,
    span: { start: 0, end: 20 },
    title: "Dinner on Sunday",
    occurredAt: "2026-10-18T15:00:00.000Z",
  },
  ...over,
})
