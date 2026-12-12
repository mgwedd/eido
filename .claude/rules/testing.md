# Testing

- The interface is pnpm + Turborepo. `pnpm verify` is one `turbo run` over every check CI runs: typecheck, lint, test (with coverage), and the repo checks as root tasks (`//#check:deps`, `//#check:deps-fixture`, `//#check:gate-deps`, `//#check:lint-coverage`, `//#check:no-js`, `//#check:no-js-fixture`, `//#check:secrets`, `//#check:versions`, `//#format:check`). Turbo runs independent tasks in parallel and caches passing ones; a second run with no changes reports `FULL TURBO`. Root tasks declare their `inputs` in `turbo.json`, so they rerun only when the files they read change.
- Run `pnpm verify` before every push and open a PR only when it passes. Locally it adds `--affected` and, for docs and images only, runs just the light checks; `pnpm verify --full` is the CI run. A failure names the task and the command to rerun it. To add or change a check, edit the task list in `scripts/verify.ts` and the task (with its `inputs`) in `turbo.json`.
- Run one check alone with `pnpm turbo run <task>`, for example `pnpm turbo run //#check:secrets`. Add `--force` to bypass the cache.
- Remote cache is off: there is no hosted service. The local cache lives in `.turbo/` and is gitignored.
- Package boundaries are enforced by dependency-cruiser (`//#check:deps`, blocking). `turbo boundaries` is not used: no package defines tags, and it would duplicate those rules.
- While iterating, one-shot `pnpm turbo run typecheck lint test --affected`.
- Tests are Vitest, next to the code as `*.test.ts` (in `apps/web`, under `test/`). Prefer plain functions you can test without a browser or network. Anything touching the gate ships with tests (see `packages/gate/AGENTS.md`).
- A test that starts a real server, child process or timer loop passes an explicit timeout as `test`'s third argument (`30_000`). Vitest's 5 s default fails on loaded CI runners.
- Do not call `eslint` or `tsc` directly when a turbo task does the job. Call `vitest` directly only for a one-shot `vitest related` or `--changed` run, or through the `test:watch` task below.
- Never put real tokens, personal data or live-service calls in tests.
- `docs/injection-eval.md` is regenerated on main only. `pnpm --filter @eido/core eval-injection` writes it from a clean checkout of `origin/main` and writes `eval-local/injection-eval.md` anywhere else. A feature PR puts its eval numbers in the PR body; the regenerated report lands in a PR of its own (`//#check:eval-report`).

## Coverage

- `pnpm turbo run test` runs `vitest run --coverage` (v8 provider) in `apps/web` (already gated at 90% since #112), `packages/ui`, `packages/gate`, `packages/core` and `packages/schemas`, and fails when a package is below 90% on lines, statements, functions or branches. The thresholds live in each package's `vitest.config.ts`. CI prints the per-package table in the job summary (`scripts/coverage-summary.ts`).
- A package with no source yet passes: the threshold applies to the files that exist.
- Exclusions are explicit and short, in the `coverage.exclude` of the package's `vitest.config.ts`, one reason comment per entry. Allowed: test files, generated code (`packages/schemas/src/generated`), config files, type-only files, and Next route glue with no logic (`layout.tsx`, `loading.tsx`, `error.tsx`, `manifest.ts`).
- Never exclude logic. Move logic out of glue into a pure function and test it. Raising coverage means writing tests, not adding exclusions; say so in the PR if you must add one.

## UI state tests (apps/web)

- Every page or component with designed states (loading, empty, populated, error, gate unreachable) ships a state table test: `apps/web/test/<name>.states.test.tsx`, using `describeStates` from `apps/web/test/render-states.tsx`. One row per state on the page's spec board; each row renders the fixture-backed tree and asserts the live region's role (`status` or `alert`) and its exact message, written as a literal in the test.
- Fixtures live in `apps/web/test/fixtures/<area>.ts`: typed, synthetic (names, addresses and ids invented, hosts `example.invalid`), and imported by tests only. `//#check:deps` (`web-test-fixtures-are-test-only`) fails when app code imports them; `//#check:deps-fixture` proves the rule fires. Fixtures for API responses are typed from `@eido/schemas`.
- A row must be able to fail: never assert the fixture's size or compare it to itself (see `no-fake-tests.md`). A state the component cannot reach gets no row.
- Test files that use `describeStates` start with `// @vitest-environment happy-dom`. Worked example: `apps/web/test/connection-banner.states.test.tsx`.

## Watch mode

- Humans: `pnpm turbo run test:watch --filter=<pkg>` (for example `--filter=@eido/gate`) starts Vitest in watch mode and reruns on file change. It does not run coverage.
- Agents: one-shot runs only, since they exit with a status. Use `pnpm turbo run typecheck lint test --affected`, or a `vitest related` or `--changed` run through turbo. Agents do not run or monitor watch mode.
