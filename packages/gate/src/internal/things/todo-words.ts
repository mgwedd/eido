import type { ThingsAddTodoIntent } from "@eido/schemas"

/**
 * The title and notes of a new to-do. Things has no field for its free text: without a title the
 * first line of `text` is the title, and what is left of it goes above the notes, so nothing the
 * owner approved is dropped. The title is empty when the to-do has no words.
 */
export function todoWords({
  title = "",
  text = "",
  notes = "",
}: ThingsAddTodoIntent["args"]): { title: string; notes: string } {
  const [first = "", ...rest] =
    title.trim() === "" ? text.trim().split(/\r?\n/) : [title, text]
  return {
    title: first,
    notes: [rest.join("\n").trim(), notes]
      .filter((part) => part !== "")
      .join("\n\n"),
  }
}
