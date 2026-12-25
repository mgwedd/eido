// How a feature says what it needs and what can go wrong, once. The guided setup, "what's new" and
// the doctor (in the app and in the terminal) are all drawn from these declarations. Adding a
// feature is one file in `features/`, one line in `features/index.ts`, and a producer for its facts.
// Pure data: no text here is ever read from the owner's mail, files or any other content.

export type SetupGroup =
  | "start"
  | "safety"
  | "mail"
  | "calendar"
  | "todos"
  | "files"
  | "money"
  | "texts"
  | "ai"
  | "devices"

const PRIVACY = "Privacy & Security"
/** The System Settings panes on the Mac that only the owner can change, by the names macOS shows. */
export const MAC_PANES = {
  automation: [PRIVACY, "Automation"],
  calendars: [PRIVACY, "Calendars"],
  contacts: [PRIVACY, "Contacts"],
  reminders: [PRIVACY, "Reminders"],
  "full-disk-access": [PRIVACY, "Full Disk Access"],
  "login-items": ["General", "Login Items & Extensions"],
  filevault: [PRIVACY, "FileVault"],
  storage: ["General", "Storage"],
} as const
export type MacPane = keyof typeof MAC_PANES

/** Repairs eido can make by itself: each is safe to run twice and can be undone (infra/stack/repairs.ts). */
export type Repair =
  | "start-again"
  | "start-core"
  | "restart-core"
  | "start-model"
  | "apply-routes"
  | "start-relay-agent"
  | "clean-old-versions"
  | "mend-settings"

/** What the person does, or presses, for one step or one fix. */
export type SetupAction =
  /** Opens a card in the app, by its kind in `apps/web/lib/things.ts`. */
  | {
      kind: "open"
      label: string
      thing: string
      params?: Readonly<Record<string, string>>
    }
  /** Something only Terminal on the Mac can do. One command, copied with one press. */
  | { kind: "terminal"; label: string; command: string }
  /** A System Settings pane. `where` names the row to switch on, exactly as macOS shows it. */
  | { kind: "mac"; label: string; pane: MacPane; where: string }
  /** A page on another site. */
  | { kind: "link"; label: string; url: string }
  /** eido writes this setting itself, after a passkey, and restarts what reads it. */
  | { kind: "setting"; label: string; settings: readonly SettingField[] }
  /** eido does it itself. */
  | { kind: "repair"; label: string; repair: Repair }

/** One value the person types or picks. `value` fixes it: then nothing is asked. */
export type SettingField = {
  key: string
  ask?: string
  hint?: string
  value?: string
}

/** Limits a step to the installs it is for. All that are given must hold. */
export type SetupFor = {
  platform?: "darwin"
  plane?: "single" | "split"
}

export type SetupStep = {
  id: string
  /**
   * Starts at 1. Raise it only when the person must look at this step again, and say why in
   * `changed`: everyone who did the earlier version gets this one step back, and nothing else.
   */
  version: number
  /**
   * What is new, for people who used the feature before: with a raised version, or at version 1 on a
   * step that is added to a feature later. Whoever had finished that feature is asked for the added
   * step once; without these words it only stands in the list.
   */
  changed?: string
  /** An act, starting with a verb: "Sign in to Proton Bridge". */
  title: string
  /**
   * Always visible: what to do there, when the button alone does not tell, or what cannot be put
   * right afterwards.
   */
  how?: string
  /** For the tooltip, about what it is and why. What to do is `how`, and what it allows is `opens`. */
  tip?: string
  /** Always visible, next to the button: what this lets eido, Claude or a company read or do. */
  opens?: readonly string[]
  /** The feature works without it. */
  optional?: true
  /**
   * Asked only of who sets eido up now. Whoever did that before there was a guided setup was told
   * then, and nothing can prove it, so it would be a question about long ago.
   */
  firstTime?: true
  only?: SetupFor
  action: SetupAction
  /**
   * The check, and the codes that prove the step is done, so it is never asked again. Leave it out
   * only when nothing can prove it; then the person ticks it.
   */
  done?: { check: string; codes: readonly string[] }
  /**
   * Its check passes only once a later step is done too, such as a project made at Google that eido
   * sees when it is told its id. Until then the person ticks it, and the check takes no tick back.
   */
  ticks?: true
}

/**
 * stop: eido, or the whole feature, does not work. warn: something is missing or will stop soon.
 * note: worth knowing, nothing is wrong. off: not set up, which is a choice and not a problem.
 */
export type CheckLevel = "ok" | "off" | "note" | "warn" | "stop"

/** The words for one answer of a check. `{detail}` is replaced by the fact's detail. */
export type CheckWords = {
  level: CheckLevel
  /** What is so, in one plain sentence. */
  says: string
  /** What it means for the person; left out when `says` already tells them. */
  means?: string
  /** The one next step. Every warn and stop has one. */
  fix?: SetupAction
  /**
   * It only says that the step `fix` opens is still to do. Until that step was done once nothing is
   * broken, so it is a note; the feature stands in the list as not done yet.
   */
  unfinished?: true
}

export type SetupCheck = {
  id: string
  /**
   * Checks that can be the reason for this one's problem. While one of them has a problem at least
   * as bad, this one is left out, so the person is told one cause and one step.
   */
  after?: readonly string[]
  /** Every answer the check can give. A producer cannot send another: `fact` is typed from these. */
  codes: Readonly<Record<string, CheckWords>>
}

export type SetupFeature = {
  id: string
  title: string
  group: SetupGroup
  /** eido is not usable without it: its steps come first, and its problems too. */
  needed?: true
  /** One or two sentences for the tooltip. */
  tip: string
  steps: readonly SetupStep[]
  checks: readonly SetupCheck[]
}

/** What a producer reports: the check, one of its codes, and at most one short plain detail. */
export type Fact = {
  check: string
  code: string
  detail?: string
}

/** What the person did about a step, and at which version. Kept in `setup.json` on the Mac. */
export type StepRecord = {
  /** `<feature>/<step>` */
  step: string
  version: number
  state: "done" | "skipped"
  at: string
}

/** Keeps the literal ids and codes, so facts and steps are checked by the compiler. */
export const defineFeature = <const F extends SetupFeature>(feature: F): F =>
  feature
