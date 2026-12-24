import { renderToStaticMarkup } from "react-dom/server"
import { expect, test } from "vitest"
import { PayloadFields } from "../components/approval-parts"
import { buildCard } from "@/lib/queue/card"

const shown = (args: Record<string, unknown>) =>
  renderToStaticMarkup(
    <PayloadFields
      fields={
        buildCard(
          "messages.send",
          JSON.stringify({ kind: "messages.send", args })
        )?.fields ?? []
      }
    />
  )

test("a text's To shows the name set apart, then the handle", () => {
  expect(shown({ to: "+15555550101", name: "Sam Rivera" })).toContain(
    '<bdi class="font-medium">Sam Rivera</bdi> +15555550101</dd>'
  )
})

test("without a name To is the handle", () => {
  const html = shown({ to: "+15555550101" })
  expect(html).toContain(">+15555550101</dd>")
  expect(html).not.toContain("<bdi")
})
