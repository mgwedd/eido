/**
 * Settings toolkit capabilities that never exist, whatever is configured or signed (ADR 0015;
 * ADR 0009 keeps passkey revocation and permission-override writes off the phone listener, and
 * the invariants rule out money movement and permanent deletes). Core's registry refuses a tool
 * with one of these names, and the gate refuses a signed tool-limit table that names one.
 */
export const FORBIDDEN_SETTINGS_TOOLS = Object.freeze([
  "passkey_revoke",
  "permission_override_set",
  "money_move",
  "permanent_delete",
] as const)
