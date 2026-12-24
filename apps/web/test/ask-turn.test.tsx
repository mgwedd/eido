// @vitest-environment happy-dom
import { expect, test } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { AskReply } from "../components/ask-turn"
import { answered } from "./fixtures/ask"

test("a source under an answer is named as the owner knows it, also where it has no title", () => {
  const [citation] = answered.citations
  if (citation === undefined) throw new Error("the answer cites nothing")
  document.body.innerHTML = renderToStaticMarkup(
    <AskReply
      result={{
        ...answered,
        citations: [
          { ...citation, tag: "M1", source: "drive", title: "Lease" },
          {
            ...citation,
            tag: "M2",
            source: "files",
            sourceRef: '["docs","tax/w2.pdf"]',
            title: undefined,
          },
        ],
      }}
      signalCounts={new Map()}
    />
  )
  const rows = [
    ...document.querySelectorAll('[aria-label="Sources"] li'),
  ].map((row) => row.textContent)
  expect(rows).toEqual([
    "[M1]LeaseGoogle Drive · Jan 4, 2030",
    "[M2]FilesFiles · Jan 4, 2030",
  ])
})
