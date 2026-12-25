/** The part of a thing under the heading `title`; its id is not the same on two cards. */
export function sectionOf(
  container: HTMLElement,
  title: string
): HTMLElement | null {
  const heading = [...container.querySelectorAll("section h3")].find(
    (h3) => h3.textContent === title
  )
  return heading?.closest("section") ?? null
}

/** Each link as its words and where it goes. */
export const linksOf = (root: ParentNode | null | undefined) =>
  [...(root?.querySelectorAll("a") ?? [])].map((a) => [
    a.textContent,
    a.getAttribute("href"),
  ])

export function buttonOf(
  root: ParentNode | null | undefined,
  label: string
): HTMLButtonElement | undefined {
  return [...(root?.querySelectorAll("button") ?? [])].find(
    (button) =>
      button.textContent === label ||
      button.getAttribute("aria-label") === label
  )
}
