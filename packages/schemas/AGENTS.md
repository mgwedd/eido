# packages/schemas

- Role: JSON Schema source of truth for intents and extractions. `src/generated` comes from `scripts/codegen.ts` and is not committed (gitignored). It is written on `pnpm install` (root `postinstall`) and by the turbo `codegen` task, which `typecheck`, `lint`, `test`, `build` and `dev` depend on. After a schema edit outside turbo, run `pnpm --filter @eido/schemas codegen`.
- Import no other workspace package (`apps/*` or `packages/*`). Every other package may import this one.
- Edit the schemas under `schemas/`, then regenerate. Never hand-edit `src/generated`.
- `src/access/` holds the access rules (ADR 0023): the tables (`model.ts`), the one function that decides (`decide.ts`), the one matcher of people and topics (`groups.ts`), the one finder of private details (`mask.ts`; words for a password in other languages go in `mask-languages.ts`), what a reader gets at each point of the scale (`view.ts`) and the words for all of it (`words.ts`). A person or a company counts only in email and texts (`groupAreas`), and rules about to be saved are checked against the ones in force (`accessRulesProblem`), so stored ones always load. Do not copy any of them into another package, and read a line's `thing` with `parseThing`, never by hand.
- Never change an edition in `ACCESS_EDITIONS` that has shipped: the owner signed it. Add a new one at the end, wider or narrower; it opens nothing until the owner picks from the list. A new kind of change gets a row in `KIND_ACCESS`, with `tap` only when nobody else is told and eido can undo it.
- A schema change touches gate, core and web; say so in the PR and run the full `pnpm verify --full`.
- Test: `pnpm turbo run typecheck lint test --filter=@eido/schemas`. Generated code is excluded from coverage; the rest is held to 90%.

## Adding a feature to the setup and the doctor

`src/setup` says once what each feature needs and what can go wrong (ADR 0025). The setup, health and update cards, the terminal doctor and the iPhone app all draw from it, so a feature brings no wizard, no "is it set up?" screen and no troubleshooting text of its own.

1. Write `src/setup/features/<feature>.ts` with `defineFeature`; `proton-mail.ts` is a full example. Add one line to `features/index.ts`, in the place a person should meet it.
2. Say in `facts.ts` (`CHECK_SOURCE`) which part answers each check, and report it there with `fact("<check>", "<code>")`. A code without words does not compile. A connection uses `connection()` and `sync()` from `features/shared.ts`, so the gate and core report it like every other.
3. Run `pnpm check:setup-steps --write` and commit `whats-new/steps.json`.
4. If people will notice the change, add `whats-new/<year>-<month>-<day>-<two digits>-<words>.json`: a title, one or two sentences, and `new`, `better` or `fixed`. The newest day is shown first, and within a day the lowest number: number by what the owner meets first, and leave gaps.

Steps:

- One act each, with a title that starts with a verb. Prefer an action in the app over Terminal. A `setting` step never touches who can reach eido, what it trusts or where its secrets are; the check refuses it.
- `done` names the codes that prove the step was done, passing trouble included (`CONNECTED`), so nobody is asked to connect again because the internet was away. Leave it out only when nothing can prove the step; then the person ticks it. When the proof comes only with a later step (a project at Google, seen once eido has its id), add `ticks: true`: the person can tick it, and the proof settles it later.
- `opens` says what eido, Claude or a company can read or do afterwards. It is always visible. Everything else that explains goes in `tip`.
- Raise `version` only when people who did the step must look at it again, and say why in `changed`. They get that one step back. A new step in an existing feature starts at 1.

Checks:

- `stop`: it does not work. `warn`: something is missing or about to stop. `note`: worth knowing. `off`: never set up, which is a choice. `ok`.
- `says` is what is so, `means` is what the person loses, `fix` is the one next step. Every `warn` and `stop` has a fix.
- Look for "connected, but reads nothing" too, not only for "connected".
- `after` names the checks that can be the cause, so one cause is told once.
- Short plain sentences: no setting names, file paths, code words or dashes. A detail is a count, a date or the name of a part of eido, never anything of the owner's.
