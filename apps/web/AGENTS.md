# apps/web

- Dark by default.
- Follow the design reference in `docs/design.md` (screens, behavior, tokens).
- Use shadcn/ui components (from `@eido/ui`).
- Approval cards are rendered only from the signed payload, never from model text.
- Every approval and every signed change is confirmed with `ConfirmButton` (`components/confirm/confirm-button.tsx`), which takes a tap or the passkey. The strength comes from `@eido/schemas` or the gate's answer, and the gate decides again. Only `lib/auth/passkey.ts` may call `navigator.credentials`.
- Who gets what (ADR 0023) is one component, `components/access/access-editor.tsx`, that takes data and callbacks, so a page, a dialog or a chat message can hold it. Its words come from `@eido/schemas` (`access/words.ts`). Put an explanation in a tooltip; keep what a signature opens in view.
- Import only `@eido/schemas` and `@eido/ui` from the workspace; talk to the gate and core over HTTP.
- UI states are tested with a state table per page: fixtures in `test/fixtures/` (synthetic, test-only, enforced by `//#check:deps`) and `describeStates` from `test/render-states.tsx`. Convention and rules: `.claude/rules/testing.md`. Worked example: `test/connection-banner.states.test.tsx`.
