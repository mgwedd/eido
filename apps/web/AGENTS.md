# apps/web

- Dark by default.
- Follow the design reference in `docs/design.md` (screens, behavior, tokens).
- Use shadcn/ui components (from `@eido/ui`).
- Help goes in `<InfoTip label="What Re-pin does">` (`components/info-tip.tsx`), not in static text: a plain string of at most two sentences and 200 characters, and a label that says what it explains (`test/info-tip-text.test.ts` fails otherwise). What someone must know before they sign, spend, delete or open access stays on the page, and so do errors and next steps.
- What could not be loaded is a `ReadProblem` (`components/day-section.tsx`), whose button says Retry, in every card. Any other failure is a `ProblemLine` (`components/trace-lines.tsx`): words in ink, only the mark red. A warning that guards a signature keeps its own louder box (`test/red-words.test.ts` lists what may be red).
- Approval cards are rendered only from the signed payload, never from model text.
- Every approval and every signed change is confirmed with `ConfirmButton` (`components/confirm/confirm-button.tsx`), which takes a tap or the passkey. The strength comes from `@eido/schemas` or the gate's answer, and the gate decides again. Only `lib/auth/passkey.ts` may call `navigator.credentials`.
- What comes up by itself where the owner just pressed, like the next approval, takes no press for a second: turn its buttons, keys and swipes off with `useSecondPressOver` (`hooks/use-second-press.ts`), never with a timer of its own.
- Who gets what (ADR 0023) is one component, `components/access/access-editor.tsx`, that takes data and callbacks, so a page, a dialog or a chat message can hold it. Its words come from `@eido/schemas` (`access/words.ts`). Put an explanation in a tooltip; keep what a signature opens in view.
- Import only `@eido/schemas` and `@eido/ui` from the workspace; talk to the gate and core over HTTP.
- UI states are tested with a state table per page: fixtures in `test/fixtures/` (synthetic, test-only, enforced by `//#check:deps`) and `describeStates` from `test/render-states.tsx`. Convention and rules: `.claude/rules/testing.md`. Worked example: `test/connection-banner.states.test.tsx`.
