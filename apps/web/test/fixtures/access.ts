import type {
  AccessTryAnswer,
  GateAccessGroup,
  GateAccessLine,
  GateAccessRules,
  GateAccessSuggestion,
  GateAccessView,
  PasswordNotice,
} from "@eido/schemas"

/** Made-up people, companies and topics. */
export const ROWAN: GateAccessGroup = {
  id: "rowan-hale",
  kind: "person",
  name: "Rowan Hale",
  match: ["rowan@example.com"],
  about: "",
  areas: [],
}
export const NURSERY: GateAccessGroup = {
  id: "example-nursery",
  kind: "company",
  name: "Example Nursery",
  match: ["example.org"],
  about: "",
  areas: [],
}
export const GARDEN: GateAccessGroup = {
  id: "garden",
  kind: "topic",
  name: "Garden",
  match: [],
  about: "plots, plants and beds",
  areas: ["email", "docs"],
}

/** Two kinds of sender: one that may open something, and one anybody can be. */
export const WRITTEN: GateAccessGroup = {
  id: "written",
  kind: "sender",
  name: "Anyone I’ve written to",
  match: ["written"],
  about: "",
  areas: [],
}
export const NEW: GateAccessGroup = {
  id: "new",
  kind: "sender",
  name: "Someone I’ve never written to",
  match: ["new"],
  about: "",
  areas: [],
}

export const accessRules = (
  over: Partial<GateAccessRules> = {}
): GateAccessRules => ({
  edition: 1,
  dial: 3,
  groups: [ROWAN, NURSERY, GARDEN],
  lines: [
    {
      party: "claude",
      thing: "group:garden",
      see: 100,
      hide: ["numbers"],
    },
  ],
  ...over,
})

export const ACCESS_HASH = "a".repeat(64)

export const accessView = (
  over: Partial<GateAccessView> = {}
): GateAccessView => ({
  verified: true,
  chosen: true,
  rules: accessRules(),
  hash: ACCESS_HASH,
  suggestions: [],
  review: false,
  ...over,
})

export const suggestion = (
  over: Partial<GateAccessSuggestion> = {},
  line: Partial<GateAccessLine> = {}
): GateAccessSuggestion => ({
  id: "b".repeat(64),
  suggests: "relax",
  kind: "email.send",
  answers: 9,
  line: { party: "claude", thing: "area:email", act: 2, ...line },
  ...over,
})

export const tryAnswer = (
  over: Partial<AccessTryAnswer> = {}
): AccessTryAnswer => ({
  matches: { topics: [], unjudged: [] },
  sensitive: false,
  password: false,
  see: 45,
  hide: ["numbers", "sensitive", "contact", "amounts"],
  act: 1,
  readFrom: "dial",
  actFrom: "dial",
  gets: "view",
  who: [{ text: "Rowan Hale" }],
  about: [{ text: "Visit on Tuesday" }],
  text: [{ text: "The nursery needs a " }, { hidden: "amounts" }],
  summarized: true,
  ...over,
})

export const passwordNotice = (
  over: Partial<PasswordNotice> = {}
): PasswordNotice => ({
  off: false,
  count: 1,
  items: [
    {
      documentId: "doc-1",
      source: "gmail",
      title: "Garden papers",
      acts: ["archive", "trash"],
    },
  ],
  ...over,
})
