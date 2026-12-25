# Eido: agent instructions

Eido is a local-first executive assistant. Only the gate (`packages/gate`) holds credentials and executes external writes. This is a pnpm + Turborepo monorepo. Decisions are recorded in `docs/adr/` (start with `0001-gate-package.md`).

## Repo layout

```
apps/web               Next.js + shadcn/ui PWA, dark by default
apps/helper            Eido Helper (Swift): EventKit, Messages and file helpers
packages/schemas       JSON Schema source of truth for intents and extractions; codegen to src/generated
packages/gate          tokens, policy, executor, audit (strict dependency allowlist)
packages/core          connectors, sync, index, context assembly, inference queue
packages/ui            shadcn/ui components (presentational)
packages/proton-drive  reads a shared Proton Drive folder, in a process the gate starts (ADR 0022)
packages/proton-crypto the reading half of @protontech/crypto, for the Proton Drive SDK
packages/eslint-config shared ESLint config
packages/typescript-config shared tsconfig bases
services/              Python services for later waves: placeholder
infra/                 tailscale serve routes (@eido/infra); launchd, pf, llama-server later
fixtures/              test fixtures, including the boundary-violation fixture
docs/                  documentation, including docs/adr/
scripts/               repo checks (gate allowlist, secret scan, boundary fixture, exact versions)
```

## Commands

```bash
pnpm install --frozen-lockfile
pnpm build                           # turbo build
pnpm turbo run typecheck lint test   # typecheck, lint and tests
pnpm verify                          # every check CI runs, as one turbo run; tasks limited to changed packages locally
pnpm verify --full                   # the exact CI run: every package
pnpm turbo run //#check:deps         # one repo check alone; also //#check:deps-fixture, //#check:gate-deps,
                                     # //#check:lint-coverage, //#check:no-js, //#check:no-js-fixture,
                                     # //#check:secrets, //#check:versions, //#format:check
pnpm format:check                    # prettier --check (uncached; verify runs it as the cached //#format:check task)
```

## Working rules

Work is worktree-driven, and claimed on an issue. Read the rule file before you do the thing it covers:

- Git: every task in its own worktree cut from `origin/main`; the `sync-main` hook keeps `main` current. `.claude/rules/git-workflow.md`
- Issues: work starts from an issue with acceptance criteria; claim it (assign yourself) before starting. A problem you find is fixed now or dropped, not filed for later. `.claude/rules/github-issues.md`
- No placeholders, fake features or dead ends: leave unfinished work out; do it now or drop it. `.claude/rules/no-placeholders.md`
- Design and plan: every UI issue links its design page and plan section; the live artifact wins over exported images. `.claude/rules/design-and-plan-traceability.md`
- Subagents: do small issues directly, use a subagent per independent piece for medium and large ones. `.claude/rules/subagent-development.md`, agent `.claude/agents/issue-implementer.md`
- Commits and PR titles: Conventional Commits. `.claude/rules/conventional-commits.md`
- TypeScript: types from `@eido/schemas`, no `any`, no casts on external input, TypeScript only. `.claude/rules/typescript.md`
- UI: use shadcn components first; hand-roll only when the registries are exhausted or the component would need warping. `.claude/rules/shadcn-first.md`
- Tests: run only the affected tests while iterating, everything before the PR. `.claude/rules/testing.md`, `.claude/rules/affected-tests.md`
- Tests must be able to fail: no assertions on the test data's own size, no self-comparisons, no padding to raise coverage. `.claude/rules/no-fake-tests.md`

## Invariants

- Every external write needs a signed approval.
- No tools for money movement or permanent deletes.
- Tokens are read only by the gate.
- Inference is local by default. A request reaches a remote model only through the gate, for a task kind on the remote-eligible list in code, under an assignment the owner signed; mail, calendar, file, finance and message content and any fenced material never leave the Mac (ADR 0012, ADR 0017; the path is built, and with no signed assignment every request runs on the local model). Two exceptions, each off until the owner signs it on. One section of a Proton Mail thread can go to Lumo, Proton's own model, to be summarized: only mail that already crossed Proton's servers in the clear, only after the gate has replaced names, addresses, numbers and links, and never to another vendor (ADR 0012, "Amendment: Lumo and Proton mail"). And short text the local model wrote can go to the remote assistant: an answer to its `ask_local` question, a summary of mail (`summarize_mail`), and the stored summaries of mail that waits for a reply (`needs_attention`). Each leaves only while the owner has signed that tool on, and only after the gate has replaced links, addresses, phone numbers, account numbers and codes with labels and withheld any text that is flagged as sensitive, copied from its source or still holds such a detail. Names of people and subjects stay readable; raw content never leaves (ADR 0018, "Amendment: redacted answers and mail tools").
- The audit log is append-only.

## Conventions

Conventional commits, as the maintainer, with no AI attribution and no model identifiers in anything pushed.

## Security rules for agents

- Never weaken a boundary rule or the gate allowlist without saying so in the PR description.
- Never commit secrets, tokens or real personal data, including as fixtures.
- Never add `pull_request_target` workflows or third-party actions.
- Never run install scripts of new dependencies.
