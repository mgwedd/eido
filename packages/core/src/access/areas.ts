import { ACCESS_AREAS } from "@eido/schemas"
import type { AccessArea } from "@eido/schemas"

// Which part of the owner's life each indexed document belongs to, for the access rules (ADR
// 0023). Transactions are rows of their own, so money has no document source.

const AREA_SOURCES: Readonly<Record<AccessArea, readonly string[]>> = {
  email: ["gmail", "proton"],
  texts: ["messages"],
  money: [],
  docs: ["drive", "files", "proton-drive", "upload"],
  calendar: ["apple-eventkit"],
  todos: ["things"],
  // Rows of their own, so no search of the index ever finds one.
  memories: [],
}

export const sourcesOf = (area: AccessArea): readonly string[] =>
  AREA_SOURCES[area]

/** The area of a document source. A source nobody listed here has none, so nobody is given it. */
export const areaOf = (source: string): AccessArea | undefined =>
  ACCESS_AREAS.find((area) => AREA_SOURCES[area].includes(source))
