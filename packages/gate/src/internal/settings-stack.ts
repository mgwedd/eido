import type { GateSettingsStack, StackSettings } from "@eido/schemas"

// The stack settings the settings toolkit may read (ADR 0015, #1209). `stack.env` holds non-secret
// settings only, but it also holds paths, hosts, addresses, URLs, client ids and pins that name
// the owner's machine and accounts. Ask answers "is it set" for every key, and shows a value only
// for a key whose value is a port, a flag, a count, a time of day or one of a few words, and only
// when the value has that form. A secret planted in `stack.env` therefore cannot reach core, the
// model or the audit log through this view: nothing outside those forms is ever copied.

type Settings = StackSettings["settings"]
type SettingKey = keyof Settings

type ValueForm =
  "port" | "flag" | "count" | "time" | { readonly words: readonly string[] }

/** The form of the value each key may show, or `hidden`. Exhaustive over the schema's keys. */
const FORM: Record<SettingKey, ValueForm | "hidden"> = {
  EIDO_STACK_LOG_DIR: "hidden",
  EIDO_TAILNET_HOST: "hidden",
  EIDO_EDGE_PORT: "port",
  EIDO_WEB_PORT: "port",
  EIDO_CORE_PORT: "port",
  EIDO_GATE_PHONE_PORT: "port",
  EIDO_GATE_EGRESS_PORT: "port",
  EIDO_GATE_SIMPLEFIN: "flag",
  EIDO_GATE_DATA_DIR: "hidden",
  EIDO_DATA_DIR: "hidden",
  EIDO_GATE_SOCKET: "hidden",
  EIDO_GATE_CONTROL_SOCKET: "hidden",
  EIDO_GATE_KEYCHAIN_PATH: "hidden",
  EIDO_PROFILE_AUDIT_EPOCH: "hidden",
  EIDO_FILE_HELPER_PATH: "hidden",
  EIDO_FILE_HELPER_SHA256: "hidden",
  EIDO_PASS_CLI_PATH: "hidden",
  EIDO_PASS_CLI_SHA256: "hidden",
  EIDO_OP_CLI_PATH: "hidden",
  EIDO_OP_CLI_SHA256: "hidden",
  EIDO_BWS_CLI_PATH: "hidden",
  EIDO_BWS_CLI_SHA256: "hidden",
  EIDO_BWS_SERVER_URL: "hidden",
  EIDO_OP_ACCOUNT_HOST: "hidden",
  EIDO_FILES_SYNC: "flag",
  EIDO_UPDATE_CHECK: "flag",
  EIDO_WEBAUTHN_RP_ID: "hidden",
  EIDO_WEBAUTHN_ORIGIN: "hidden",
  EIDO_GOOGLE_REDIRECT_URI: "hidden",
  EIDO_GATE_PHONE_BASE_PATH: "hidden",
  EIDO_CORE_BASE_PATH: "hidden",
  EIDO_GATE_PHONE_ALLOWED_HOSTS: "hidden",
  EIDO_CORE_ALLOWED_HOSTS: "hidden",
  EIDO_STACK_PLANE: { words: ["single", "split"] },
  EIDO_EVENTKIT_HELPER: "hidden",
  EIDO_EVENTKIT_HELPER_SHA256: "hidden",
  EIDO_PUSH_VAPID_SUBJECT: "hidden",
  EIDO_PUSH_WINDOW_MS: "count",
  EIDO_APNS_TEAM_ID: "hidden",
  EIDO_APNS_KEY_ID: "hidden",
  EIDO_APNS_TOPIC: "hidden",
  EIDO_APNS_ENVIRONMENT: { words: ["production", "development"] },
  EIDO_GOOGLE_CLIENT_ID: "hidden",
  EIDO_GMAIL_CLIENT_ID: "hidden",
  EIDO_GMAIL_READ_CLIENT_ID: "hidden",
  EIDO_DRIVE_CLIENT_ID: "hidden",
  EIDO_BRIDGE_HOST: "hidden",
  EIDO_BRIDGE_USERNAME: "hidden",
  EIDO_BRIDGE_IMAP_PORT: "port",
  EIDO_BRIDGE_SMTP_PORT: "port",
  EIDO_BRIDGE_TLS: { words: ["starttls", "tls"] },
  EIDO_BRIDGE_CERT_PATH: "hidden",
  EIDO_BRIDGE_CERT_SHA256: "hidden",
  EIDO_BRIDGE_SEARCH_FOLDERS: "hidden",
  EIDO_PROTON_CALENDAR_OWNER_ADDRESS: "hidden",
  EIDO_OWNER_ADDRESS: "hidden",
  EIDO_DEV_VAULT: "flag",
  EIDO_GATE_VAULT_FILE: "hidden",
  EIDO_HEADROOM_URL: "hidden",
  EIDO_HEADROOM_SOCKET: "hidden",
  EIDO_ASSISTANT_RELAY_URL: "hidden",
  EIDO_ASSISTANT_SURFACES: "hidden",
  EIDO_LLAMA_HOST: "hidden",
  EIDO_LLAMA_PORT: "port",
  EIDO_LLAMA_CHAT_TEMPLATE_KWARGS: "hidden",
  EIDO_APPLE_CALENDARS: "hidden",
  EIDO_CORE_ROLE_PUBLIC_KEY: "hidden",
  EIDO_PROTON_USERNAME: "hidden",
  EIDO_REPLIES_CONFIG: "hidden",
  EIDO_TRIAGE_CONFIG: "hidden",
  EIDO_EXTRACTION_BACKFILL_CONFIG: "hidden",
  EIDO_DRIVE_CHECK_HOURS: "count",
  EIDO_THINGS_SYNC_MINUTES: "count",
  EIDO_SIMPLEFIN_MAX_RANGE_DAYS: "count",
  EIDO_SIMPLEFIN_SYNC_TIME: "time",
  EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES: "count",
  EIDO_DIGEST_SECTION_TOKENS: "count",
  EIDO_MODEL_LOCK: "hidden",
  EIDO_MODEL_DIR: "hidden",
  EIDO_LLAMA_SERVER_BIN: "hidden",
  EIDO_LLAMA_MODEL: "hidden",
  EIDO_LLAMA_SMALL_MODEL: "hidden",
  EIDO_LLAMA_SMALL_PORT: "port",
}

const PORT = /^[1-9]\d{0,4}$/
const FLAG = /^[01]$/
const COUNT = /^[1-9]\d{0,8}$/
const TIME = /^([01]?\d|2[0-3]):[0-5]\d$/

function hasForm(form: ValueForm, value: string): boolean {
  if (form === "port") return PORT.test(value) && Number(value) <= 65_535
  if (form === "flag") return FLAG.test(value)
  if (form === "count") return COUNT.test(value)
  if (form === "time") return TIME.test(value)
  return form.words.includes(value)
}

/**
 * The content-free view of the supervisor's `stack.env` settings: every known key with whether it
 * is set, and the value of the keys that may show one. The file's hash is not copied.
 */
export function stackSettingsView(stack: StackSettings): GateSettingsStack {
  const settings: GateSettingsStack["settings"] = []
  const present = new Map<string, string | undefined>(
    Object.entries(stack.settings)
  )
  for (const [key, form] of Object.entries(FORM)) {
    const value = present.get(key)
    if (value === undefined) {
      settings.push({ key, set: false })
      continue
    }
    settings.push(
      form !== "hidden" && hasForm(form, value)
        ? { key, set: true, value }
        : { key, set: true }
    )
  }
  return { file: stack.sha256 !== null, settings }
}
