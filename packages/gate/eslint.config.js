import { config } from "@eido/eslint-config/base"

const MAIL_DELETE =
  "The gate never deletes mail permanently: move to Trash instead (#195)."

const FLAG_CHANGE =
  "Only bridge/sorter.ts changes a flag, and only \\Seen: a flag is how IMAP deletes."

const METHODS =
  "/^(messageDelete|expunge|mailboxDelete|mailboxClose|mailboxRename)$/"
const COMMANDS = "/^\\s*(UID\\s+)?(EXPUNGE|CLOSE|DELETE|STORE)\\b/i"

const FLAG_METHODS = "/^messageFlags(Add|Set|Remove)$/"

// Lint cannot follow a string built at run time ('ex' + 'punge', '\Del' + 'eted'). The adapter
// tests back this up: the fake Bridge records every command the gate sends and they assert that
// none is EXPUNGE, CLOSE, DELETE or carries \Deleted. Of STORE, the mail adapter sends none
// (bridge.test.ts) and the sorter only the one that sets or takes off \Seen (sorter.test.ts).

const NEVER_DELETES = [
  // The imapflow methods that delete, by name in any position: member access, a
  // destructured or renamed key, or any other identifier.
  { selector: `Identifier[name=${METHODS}]`, message: MAIL_DELETE },
  // The same names as strings: computed access, Reflect.get, string-keyed destructuring.
  { selector: `Literal[value=${METHODS}]`, message: MAIL_DELETE },
  {
    selector: `TemplateElement[value.raw=${METHODS}]`,
    message: MAIL_DELETE,
  },
  // Raw IMAP through the client, which could send EXPUNGE, CLOSE, DELETE or STORE.
  {
    selector:
      "MemberExpression[object.name=/^(client|imap)$/][property.name=/^(run|exec)$/]",
    message: MAIL_DELETE,
  },
  {
    selector: `CallExpression[callee.property.name=/^(run|exec)$/] > Literal.arguments[value=${COMMANDS}]`,
    message: MAIL_DELETE,
  },
  {
    selector: `CallExpression[callee.property.name=/^(run|exec)$/] > TemplateLiteral.arguments > TemplateElement[value.raw=${COMMANDS}]`,
    message: MAIL_DELETE,
  },
  // The \Deleted flag that STORE sets before an expunge.
  {
    selector: "Literal[value=/\\\\Deleted/i]",
    message: MAIL_DELETE,
  },
  {
    selector: "TemplateElement[value.raw=/Deleted/i]",
    message: MAIL_DELETE,
  },
]

const NO_FLAGS = [
  "Identifier[name",
  "Literal[value",
  "TemplateElement[value.raw",
].map((name) => ({
  selector: `${name}=${FLAG_METHODS}]`,
  message: FLAG_CHANGE,
}))

export default [
  ...config,
  {
    files: ["**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...NEVER_DELETES, ...NO_FLAGS],
    },
  },
  {
    files: ["src/internal/bridge/sorter.ts"],
    rules: { "no-restricted-syntax": ["error", ...NEVER_DELETES] },
  },
]
