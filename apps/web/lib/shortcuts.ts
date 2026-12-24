import { THINGS, type Thing, type ThingKind } from "@/lib/things"

/** Milliseconds the "g" prefix waits for its second key. */
export const GO_TIMEOUT_MS = 1500

/** The input id of the question box. */
export const ASK_INPUT_ID = "ask-question"

type LegendGroup = {
  title: string
  items: readonly { keys: readonly string[]; label: string }[]
}

/** The keys that open a thing after "g", from its own row, so a thing and its key are defined once. */
export const GO_KEYS: readonly {
  key: string
  kind: ThingKind
  label: string
}[] = THINGS.flatMap(({ kind, title, key }: Thing) =>
  key === undefined ? [] : [{ key, kind, label: title }]
)

const LEGEND: readonly LegendGroup[] = [
  {
    title: "Open",
    items: [
      { keys: ["⌘", "K"], label: "Everything" },
      ...GO_KEYS.map(({ key, label }) => ({ keys: ["g", key], label })),
    ],
  },
  {
    title: "Anywhere",
    items: [
      { keys: ["/"], label: "Type a message" },
      { keys: ["↵"], label: "Send" },
      { keys: ["⇧", "↵"], label: "New line" },
      { keys: ["Esc"], label: "Leave the box, or full size" },
      { keys: ["?"], label: "Show shortcuts" },
      { keys: ["d"], label: "Toggle theme" },
    ],
  },
  {
    title: "Waiting for you",
    items: [
      { keys: ["j"], label: "Next" },
      { keys: ["k"], label: "Previous" },
      { keys: ["Enter"], label: "Open" },
      { keys: ["a"], label: "Approve" },
      { keys: ["e"], label: "Edit and approve" },
      { keys: ["r"], label: "Turn down" },
      { keys: ["s"], label: "Skip to the next one" },
      { keys: ["Esc"], label: "Back to the list" },
    ],
  },
  {
    title: "Replies you owe",
    items: [
      { keys: ["j"], label: "Next" },
      { keys: ["k"], label: "Previous" },
      { keys: ["Enter"], label: "Open it" },
      { keys: ["Esc"], label: "Close it" },
      { keys: ["d"], label: "Done, or Clear a text" },
    ],
  },
]

/** The legend that `?` and the settings card show: only shortcuts that work. */
export function legendGroups(): readonly LegendGroup[] {
  return LEGEND
}

/** A field the user types into: a key there is text, never a shortcut. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)
}

/** A control that already acts on Enter. */
export function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return (
    isTypingTarget(target) ||
    target.closest("button, a[href], summary, [role='button']") !== null
  )
}

/** On the layer a full-size card fills: shortcuts still act on the card in it. */
export const FULL_SIZE_ATTRIBUTE = "data-full-size"

/** Whether something on top of the chat and its full-size card, such as a prompt, takes the keys. */
export function isDialogOpen(): boolean {
  return (
    document.querySelector(`[role="dialog"]:not([${FULL_SIZE_ATTRIBUTE}])`) !==
    null
  )
}

/** True when a bare key press may act as a shortcut. */
export function isShortcutEvent(event: KeyboardEvent): boolean {
  if (event.defaultPrevented) return false
  if (event.metaKey || event.ctrlKey || event.altKey) return false
  if (isTypingTarget(event.target)) return false
  return !isDialogOpen()
}
