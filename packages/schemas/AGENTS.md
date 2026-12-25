# packages/schemas

- Role: JSON Schema source of truth for intents and extractions. `src/generated` comes from `scripts/codegen.ts` and is not committed (gitignored). It is written on `pnpm install` (root `postinstall`) and by the turbo `codegen` task, which `typecheck`, `lint`, `test`, `build` and `dev` depend on. After a schema edit outside turbo, run `pnpm --filter @eido/schemas codegen`.
- Import no other workspace package (`apps/*` or `packages/*`). Every other package may import this one.
- Edit the schemas under `schemas/`, then regenerate. Never hand-edit `src/generated`.
- `src/access/` holds the access rules (ADR 0023): the tables (`model.ts`), the one function that decides (`decide.ts`), the one matcher of people and topics (`groups.ts`), the one finder of private details (`mask.ts`), what a reader gets at each point of the scale (`view.ts`) and the words for all of it (`words.ts`). A person or a company counts only in email and texts (`groupAreas`), and rules about to be saved are checked against the ones in force (`accessRulesProblem`), so stored ones always load. Do not copy any of them into another package, and read a line's `thing` with `parseThing`, never by hand.
- Never change an edition in `ACCESS_EDITIONS` that has shipped: the owner signed it. Add a new one at the end, wider or narrower; it opens nothing until the owner picks from the list. A new kind of change gets a row in `KIND_ACCESS`, with `tap` only when nobody else is told and eido can undo it.
- A schema change touches gate, core and web; say so in the PR and run the full `pnpm verify --full`.
- Test: `pnpm turbo run typecheck lint test --filter=@eido/schemas`. Generated code is excluded from coverage; the rest is held to 90%.
