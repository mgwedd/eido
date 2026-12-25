import { act } from "react"
import { SECOND_PRESS_MS } from "../hooks/use-second-press"

/** Until what came up by itself has stood on screen long enough to take a press. */
export const stood = () =>
  act(() => new Promise((done) => setTimeout(done, SECOND_PRESS_MS + 100)))
