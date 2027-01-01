// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { placesIn, playFrom } from "../lib/clean/motion"

type Move = { text: string; frames: unknown }
let root: HTMLElement
let moves: Move[]
let finish: (() => void)[]
/** Where each element is drawn, by its text. */
let drawn: Map<string, [left: number, top: number]>

beforeEach(() => {
  moves = []
  finish = []
  drawn = new Map()
  root = document.createElement("div")
  document.body.append(root)
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (
    this: Element
  ) {
    const at = drawn.get(this.textContent)
    return (at === undefined
      ? []
      : [new DOMRect(at[0], at[1], 40, 20)]) as unknown as DOMRectList
  })
  Element.prototype.animate = function (this: Element, frames: unknown) {
    moves.push({ text: this.textContent, frames })
    const finished = new Promise<void>((resolve) => {
      finish.push(resolve)
    })
    return { finished } as unknown as Animation
  }
})
afterEach(() => {
  root.remove()
  vi.restoreAllMocks()
  Reflect.deleteProperty(Element.prototype, "animate")
})

const words = (...list: string[]) => {
  root.innerHTML = list
    .map((word, at) => `<span data-at="${String(at)}">${word}</span>`)
    .join("")
}

describe("the cleaner's motion", () => {
  test("glides a word along its line, fades one that changed lines, leaves the rest", () => {
    words("pay", "the", "yard")
    drawn = new Map([
      ["pay", [0, 0]],
      ["the", [50, 0]],
      ["yard", [100, 0]],
    ])
    const before = placesIn(root)
    drawn.set("the", [80, 0]).set("yard", [0, 30])
    playFrom(root, before, new Map())
    expect(moves).toEqual([
      {
        text: "the",
        frames: [{ transform: "translate(-30px,0px)" }, { transform: "none" }],
      },
      { text: "yard", frames: [{ opacity: 0 }, { opacity: 1 }] },
    ])
  })

  test("flies a hidden detail from the text to the row, then takes the ghost away", async () => {
    root.innerHTML = '<button data-detail="1">Dana</button>'
    drawn.set("Dana", [10, 10])
    const before = placesIn(root)
    root.innerHTML = '<ul><li data-detail="1">Dana Whitlock</li></ul>'
    drawn.set("Dana Whitlock", [200, 300])
    playFrom(root, before, new Map([[1, "Dana"]]))
    const ghost = document.querySelector('[aria-hidden="true"]')
    expect(ghost?.textContent).toBe("Dana")
    expect(moves).toMatchObject([
      {
        text: "Dana",
        frames: [
          { transform: "translate(10px,10px) scale(1.06)" },
          { offset: 0.45 },
          { transform: "translate(200px,300px) scale(1)" },
        ],
      },
    ])
    finish.forEach((done) => {
      done()
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(document.querySelector('[aria-hidden="true"]')).toBeNull()
  })

  test("does not fly a detail that is out of sight, and never more than a few", () => {
    const many = Array.from({ length: 30 }, (_, n) => n)
    root.innerHTML = many
      .map((n) => `<button data-detail="${String(n)}">d${String(n)}</button>`)
      .join("")
    many.forEach((n) => drawn.set(`d${String(n)}`, [0, n === 0 ? 9_000 : n]))
    const before = placesIn(root)
    playFrom(root, before, new Map(many.map((n) => [n, `d${String(n)}`])))
    expect(moves).toHaveLength(14)
    expect(moves.map((move) => move.text)).not.toContain("d0")
  })

  test("does nothing in a browser that can't animate", () => {
    Reflect.set(root, "animate", undefined)
    words("pay")
    drawn.set("pay", [0, 0])
    const before = placesIn(root)
    drawn.set("pay", [50, 0])
    playFrom(root, before, new Map())
    expect(moves).toEqual([])
  })
})
