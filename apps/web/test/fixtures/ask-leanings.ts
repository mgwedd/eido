// Synthetic fixtures for the Ask leanings view. Imported by tests only; never by app code
// (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
import type { CoreApiAskLeanings } from "@eido/schemas"

/** Files lead, so the order on screen can only come from the response. */
export const counted: CoreApiAskLeanings = {
  since: "2030-09-14T08:00:00Z",
  questions: 212,
  routes: { search: 148, read: 31, propose: 22, chat: 11 },
  areas: { email: 41, calendar: 33, files: 96, things: 18 },
  order: ["files", "email", "calendar", "things"],
}

/** Nothing counted since the last reset: core falls back to its default order. */
export const uncounted: CoreApiAskLeanings = {
  since: "2030-12-01T09:30:00Z",
  questions: 0,
  routes: { search: 0, read: 0, propose: 0, chat: 0 },
  areas: { email: 0, calendar: 0, files: 0, things: 0 },
  order: ["email", "calendar", "files", "things"],
}

export const singleQuestion: CoreApiAskLeanings = {
  since: "2030-12-01T09:30:00Z",
  questions: 1,
  routes: { search: 1, read: 0, propose: 0, chat: 0 },
  areas: { email: 1, calendar: 0, files: 0, things: 0 },
  order: ["email", "calendar", "files", "things"],
}
