/**
 * Settings toolkit capabilities that never exist, whatever is configured or signed (ADR 0015;
 * ADR 0009 keeps permission-override writes off the phone listener, ADR 0023 lets no tool change
 * who gets what, ADR 0024 lets only the owner's passkey install an update of eido, and the
 * invariants rule out money movement and permanent deletes). This is what
 * the owner is shown; `isForbiddenSettingsTool` refuses every other name for the same things.
 */
export const FORBIDDEN_SETTINGS_TOOLS = Object.freeze([
  "access_rules_change",
  "passkey_add",
  "passkey_revoke",
  "stack_control",
  "permission_override_set",
  "money_move",
  "permanent_delete",
  "update_install",
] as const)

/** The one tool about the stack: it reads its settings and starts or stops nothing. */
const STACK_READ = "stack_settings_read"

const FORBIDDEN_WORDS: ReadonlySet<string> = new Set([
  "access",
  "admin",
  "approval",
  "approvals",
  "auth",
  "control",
  "device",
  "elevate",
  "elevation",
  "enroll",
  "enrolment",
  "login",
  "narrow",
  "passkey",
  "passkeys",
  "recover",
  "recovery",
  "sessions",
  "setup",
  "stack",
  "tap",
  "update",
])

/**
 * Whether a tool may never be offered, by its name: one listed above, or one named after the
 * access rules, a passkey, a sign-in, an approval, or the control, setup or update of eido itself. Core's registry
 * refuses such a tool, and the gate a signed tool-limit table that names one.
 */
export function isForbiddenSettingsTool(name: string): boolean {
  return (
    FORBIDDEN_SETTINGS_TOOLS.some((forbidden) => forbidden === name) ||
    (name !== STACK_READ &&
      name.split("_").some((word) => FORBIDDEN_WORDS.has(word)))
  )
}

/** The routes a proposal of the settings toolkit may send the owner to sign at, and no other. */
const PROPOSAL_ROUTES =
  /^\/(?:(?:permissions\/tools|inference\/routes|file-roots)\/prepare|connector-settings\/[^/]+\/repin)$/

export const isSettingsProposalRoute = (route: string): boolean =>
  PROPOSAL_ROUTES.test(route)
