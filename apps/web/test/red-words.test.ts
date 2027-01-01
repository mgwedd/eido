import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "vitest"

/** Files that may still write in red, each with what is red in it. Everything else is a ProblemLine. */
const STILL_RED: Readonly<Record<string, string>> = {
  "components/access/access-editor.tsx":
    "rules that could not be checked, over the button that signs new ones",
  "components/admin-dev-view.tsx": "a reason code in the developer log",
  "components/altered-approval.tsx":
    "the version that is not what was approved",
  "components/approval-parts.tsx":
    "what the gate warns of, and a remark on a field that will be signed",
  "components/bill-row.tsx": "a date that has passed",
  "components/due-soon-card.tsx": "a date that has passed",
  "components/exact.tsx": "characters nobody can see, in a text to be signed",
  "components/injection-flag.tsx": "a text that tried to give instructions",
  "components/recovery-banner.tsx": "someone else may be taking the account",
  "components/replies/row.tsx": "a text that tried to give instructions",
  "components/things/marks.tsx": "the mark for stopped",
  "components/trace-lines.tsx": "the mark of a ProblemLine",
}

test("a problem is said one way: only marks, dates and warnings before a signature are red", () => {
  const web = fileURLToPath(new URL("..", import.meta.url))
  const red = readdirSync(join(web, "components"), { recursive: true })
    .map((path) => join("components", String(path)))
    .filter(
      (path) =>
        path.endsWith(".tsx") &&
        /\btext-destructive\b|<Alert\b[^>]*variant="destructive"/.test(
          readFileSync(join(web, path), "utf8")
        )
    )
  expect(red.sort()).toEqual(Object.keys(STILL_RED).sort())
})
