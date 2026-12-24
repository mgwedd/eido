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
export const YARD: GateAccessGroup = {
  id: "example-yard",
  kind: "company",
  name: "Example Yard",
  match: ["example.org"],
  about: "",
  areas: [],
}
export const BOATS: GateAccessGroup = {
  id: "boats",
  kind: "topic",
  name: "Boats",
  match: [],
  about: "sailing and moorings",
  areas: ["email", "docs"],
}

export const accessRules = (
  over: Partial<GateAccessRules> = {}
): GateAccessRules => ({
  dial: 3,
  groups: [ROWAN, YARD, BOATS],
  lines: [
    {
      party: "claude",
      thing: "group:boats",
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
  about: [{ text: "Survey on Tuesday" }],
  text: [{ text: "The yard needs a " }, { hidden: "amounts" }],
  summarized: true,
  ...over,
})

export const passwordNotice = (
  over: Partial<PasswordNotice> = {}
): PasswordNotice => ({
  off: false,
  count: 1,
  items: [{ documentId: "doc-1", source: "gmail", title: "Boat papers" }],
  ...over,
})
