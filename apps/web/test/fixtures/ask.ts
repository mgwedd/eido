import type {
  CoreApiAskResponse,
  GateFileRootsRequest,
  GateInferenceRoutes,
  GateSettingsTools,
  GateSettingsToolsPrepared,
} from "@eido/schemas"
import { settingHash } from "../owner-gate"

export const answered: CoreApiAskResponse = {
  status: "answered",
  answer:
    "The invoice was paid [M1]. An unchecked reference [M99] stays plain.",
  citations: [
    {
      tag: "M1",
      documentId: "a".repeat(64),
      source: "gmail",
      sourceRef: "gm-invoice",
      title: "Invoice from Ada Quill",
      occurredAt: "2030-01-04T12:00:00Z",
      injectionSuspected: false,
      injectionReasons: [],
    },
  ],
  coverage: {
    searched: 1284,
    matched: 12,
    readInFull: 1,
    label: "read 1 of 12 matching messages in full",
  },
  facts: { matchCount: 12 },
  figures: [
    { key: "matched", value: 12, location: "/coverage/matched" },
    { key: "searched", value: 1284, location: "/coverage/searched" },
    { key: "readInFull", value: 1, location: "/coverage/readInFull" },
  ],
  followUps: [
    {
      label: "Archive matching emails",
      intent: {
        kind: "email.archive",
        connector: "gmail",
        args: { messageIds: ["gm-invoice"] },
      },
    },
  ],
  droppedTags: [],
  possiblyTruncated: false,
}

/** A chat turn: a plain reply, no sources, nothing counted from the owner's data. */
export const chatReply: CoreApiAskResponse = {
  ...answered,
  route: "chat",
  answer: "Happy to help. What would you like to look at first?",
  citations: [],
  followUps: [],
  figures: [],
  coverage: {
    searched: 0,
    matched: 0,
    readInFull: 0,
    label: "nothing searched",
  },
  facts: { matchCount: null },
}

export const noMatch: CoreApiAskResponse = {
  ...answered,
  status: "no_match",
  answer: 'No match found for "late fee" in 1,284 indexed messages.',
  citations: [],
  followUps: [],
  figures: [],
  coverage: {
    searched: 1284,
    matched: 0,
    readInFull: 0,
    label: "read 0 of 0 matching messages in full",
  },
  facts: { matchCount: 0 },
}
export const refused: CoreApiAskResponse = {
  ...noMatch,
  status: "refused",
  answer: "",
  reason:
    "The matching message exceeds the context budget. Narrow the question.",
}
export const truncated: CoreApiAskResponse = {
  ...answered,
  possiblyTruncated: true,
}

/** The tool limits in force when `settingsAnswered` came: none of the owner's own. */
export const toolsInForce = { tools: [] } satisfies GateSettingsTools

/** The tool-limit table a settings proposal asks to sign. */
export const toolLimits = {
  tools: [{ name: "settings_read", enabled: false, approval: "none" }],
} satisfies GateSettingsTools

/** The gate's prepare answer for `toolLimits`: hash over the canonical table and challenge over the control array, from Python hashlib. */
export const toolLimitsPrepared: GateSettingsToolsPrepared = {
  id: "ctl-7",
  purpose: "policy.set",
  target: "settings-tools",
  payloadHash:
    "6c0e2505c10388c54ec2b4eeca61103083c711c88741b5c66f5d49b5b49160e0",
  nonce: "N".repeat(43),
  challenge: "XQOq-zHiQZei9T8ZIZ5d3-0OG8U73x2FGIRGlcavUIg",
  table: {
    tools: [{ approval: "none", enabled: false, name: "settings_read" }],
  },
}

/** A settings-mode answer with a tool-limit card and a manifest re-pin card (#1163). */
export const settingsAnswered: CoreApiAskResponse = {
  status: "answered",
  answer: "Sign the card to turn it off.",
  citations: [],
  coverage: {
    searched: 0,
    matched: 0,
    readInFull: 0,
    label: "read 0 of 0 matching messages in full",
  },
  facts: { matchCount: 0 },
  figures: [],
  followUps: [],
  droppedTags: [],
  possiblyTruncated: false,
  proposals: [
    {
      what: "tool settings_read",
      from: "enabled, approval none",
      to: "disabled, approval none",
      ceremony: {
        purpose: "policy.set",
        target: "settings-tools",
        route: "/permissions/tools/prepare",
        payload: toolLimits,
        replaces: settingHash(toolsInForce),
      },
    },
    {
      what: "connector notes manifest",
      from: "pinned manifest, connector off",
      to: "current manifest (1 added, 0 removed), connector on",
      ceremony: {
        purpose: "manifest.pin",
        target: "notes",
        route: "/connector-settings/notes/repin",
        payload: {},
      },
    },
  ],
}

/** The bucket list in force when `routesAnswered` came: `cloud` plans searches and no more. */
export const routesInForce = {
  buckets: [
    {
      name: "cloud",
      kinds: ["ask.plan"],
      provider: { vendor: "anthropic", model: "test-model" },
    },
  ],
} satisfies GateInferenceRoutes

/** The bucket list an inference route proposal asks to sign: digest summaries moved to `cloud`. */
export const movedRoutes = {
  buckets: [
    {
      name: "cloud",
      kinds: ["ask.plan", "digest.summarize"],
      provider: { vendor: "anthropic", model: "test-model" },
    },
  ],
} satisfies GateInferenceRoutes

/** The folder list a folder proposal hands to review: one folder added. */
export const proposedFolders = {
  roots: [
    { id: "notes", path: "/Users/example/Notes", trashDir: ".eido-trash" },
    {
      id: "projects",
      path: "/Users/example/Projects",
      trashDir: ".eido-trash",
    },
  ],
} satisfies GateFileRootsRequest

/** A settings-mode answer with one card, which turns a tool on: that takes the passkey. */
export const turnedOff: GateSettingsTools = {
  tools: [{ name: "settings_read", enabled: false, approval: "none" }],
}
export const turnedOn: GateSettingsTools = {
  tools: [{ name: "settings_read", enabled: true, approval: "none" }],
}
export const turnOnAnswered: CoreApiAskResponse = {
  ...settingsAnswered,
  proposals: [
    {
      what: "tool settings_read",
      from: "disabled, approval none",
      to: "enabled, approval none",
      ceremony: {
        purpose: "policy.set",
        target: "settings-tools",
        route: "/permissions/tools/prepare",
        payload: turnedOn,
        replaces: settingHash(turnedOff),
      },
    },
  ],
}

/** A settings-mode answer with an inference route card and a folder card (#1192). */
export const routesAnswered: CoreApiAskResponse = {
  ...settingsAnswered,
  answer: "Sign the cards to apply them.",
  proposals: [
    {
      what: "inference route for digest.summarize",
      from: "local model",
      to: "bucket cloud",
      ceremony: {
        purpose: "policy.set",
        target: "inference-routes",
        route: "/inference/routes/prepare",
        payload: movedRoutes,
        replaces: settingHash(routesInForce),
      },
    },
    {
      what: "allowed folder projects",
      from: "not allowed",
      to: "/Users/example/Projects",
      ceremony: {
        purpose: "policy.set",
        target: "file-roots",
        route: "/file-roots/prepare",
        payload: proposedFolders,
      },
    },
  ],
}
