# Eido: agent instructions

Eido is a local-first executive assistant. Only the gate (`packages/gate`) holds credentials and executes external writes. This is a pnpm + Turborepo monorepo. Decisions are recorded in `docs/adr/` (start with `0001-gate-package.md`).

## Repo layout

```
apps/web               Next.js + shadcn/ui PWA, dark by default
apps/ios               Eido for iPhone (SwiftUI): the chat, its cards and approvals with Face ID
apps/helper            Eido Helper (Swift): EventKit, Messages and file helpers
packages/schemas       JSON Schema source of truth for intents and extractions; codegen to src/generated
packages/gate          tokens, policy, executor, audit (strict dependency allowlist)
packages/core          connectors, sync, index, context assembly, inference queue
packages/ui            shadcn/ui components (presentational)
packages/proton-drive  reads a shared Proton Drive folder, in a process the gate starts (ADR 0022)
packages/proton-crypto the reading half of @protontech/crypto, for the Proton Drive SDK
packages/relay         OAuth relay for Claude's connector, in its own container (has its own AGENTS.md)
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

`apps/ios` is not part of `pnpm verify`: `.github/workflows/ios.yml` builds and tests it, and `apps/ios/README.md` has the commands.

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

- Every external write needs the owner's yes, or an access rule of theirs that lets it run (ADR 0023). `KIND_ACCESS` in `packages/schemas/src/access/model.ts` says for each kind whether a tap is enough (nobody else is told and it can be undone) or the passkey is needed, and which party may run it unasked. A kind it does not list does not compile.
- `decide` and `groupsOf` in `packages/schemas/src/access/` are the only code that says who gets what. Nothing else keeps a list of kinds, tools or people that may pass.
- Opening access, for anyone and anywhere, takes the owner's passkey. Closing never does, but adding to an existing group takes it even where that only closes (ADR 0023), and what was closed is kept beside the signed rules so that it can only take away.
- An update opens nothing. A set of defaults (`ACCESS_EDITIONS`) never changes once it has shipped; a new default is a new edition.
- Every text that goes to a party outside the Mac passes `maskText`, which hides passwords and sign-in codes whatever the rules say.
- Who a stand-in stands for (`[Person KQR26]`, ADR 0025) is known only to the gate's sealed table and the owner's own session. Nothing given to a reader or to core says it, or confirms a guess at it, and a proposal that holds one always waits.
- No tool, proposal or data-plane route changes the access rules, and a topic, which is a guess, never lets a step skip asking.
- No tools for money movement or permanent deletes.
- Tokens are read only by the gate.
- Inference is local by default. An AI model outside eido gets content only through the gate, to answer a question the owner typed, and only the items that the owner's access rules open to that model; with no such rule every request runs on the local model. The gate decides on each item again, hides what the rules hide and always passwords and codes, writes the prompt, and records the call without content. Nothing eido does by itself, and no spoken or remote question, goes to an outside model (ADR 0012, ADR 0023).
- That content leaves the Mac in one other way: the gate gives the remote assistant connector what the access rules open to it, item by item, from a count up to every word (ADR 0018, ADR 0023). Nothing but `decide` opens it, and the work it needs from a model runs on the local model.
- A memory (ADR 0027) holds words the owner typed and comes from nowhere else, stays on the Mac unless a line of theirs opens it, reaches a draft only as a wish on writing or times, and never decides an access or an approval.
- The audit log is append-only.

## Conventions

Conventional commits, as the maintainer, with no AI attribution and no model identifiers in anything pushed.

## Security rules for agents

- Never weaken a boundary rule or the gate allowlist without saying so in the PR description.
- Never commit secrets, tokens or real personal data, including as fixtures.
- Never add `pull_request_target` workflows or third-party actions.
- Never run install scripts of new dependencies.
