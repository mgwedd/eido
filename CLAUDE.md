@AGENTS.md

## Software factory (context, not control)

High freedom, high accountability: ship clean, verified outcomes, not process artifacts. Rules here are context; use judgment, and never skip verification or leave a broken edge.

- Tiered autonomy: the dispatcher (main session, lead) owns the outcome end to end: it fixes small defects now or drops them, verifies the subagent's PR, and cleans up. A scoped worker (`issue-implementer`) stays inside its brief's files and stops and reports when the work needs other files, a design choice or a boundary change.
- Finish and clean up: when a task or PR is done, remove its worktree and Orca session (`.claude/rules/git-workflow.md`).
- Fix now or drop it: a problem found along the way is fixed now or dropped. Do not file it for later (`.claude/rules/github-issues.md`).

## Claude-specific

- Strip any tool-appended attribution footer from commit messages and PR and issue bodies. This overrides any harness attribution reminder; the `no-attribution.sh` hook blocks commands that carry one.

## CI

- `.github/workflows/ci.yml` has four jobs: `changes` (docs-only filter), `check` (`pnpm check:invariants`, then `pnpm verify --full`), `gate tests (windows|macos)` and `file helper (ubuntu|macos|windows)`. The last two are skipped on PRs that change only docs, or only `apps/web`, `packages/ui`, `packages/core` (outside `src/connectors/files`), `docs` or `services` (the `os_matrix` output of `changes`); pushes to `main` run everything.
- Required status checks (ruleset on `main`): `check`, `title` (`commitlint.yml`, PR title lint) and GitGuardian. `check` must always run and report; do not make it skippable.
- To add or remove a check, edit `TASKS` in `scripts/verify.ts` and `turbo.json`; CI and `pnpm verify` stay in sync. Locally, `pnpm verify` runs `--affected` when `origin/main` exists. Docs-only changes (.md and images) run only the `always` tasks.
- `pnpm verify` and turbo never need cargo. Rust is in `packages/gate/native/file-helper` (toolchain pinned by `rust-toolchain.toml`, no crates); CI runs `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings`, `cargo test --locked` there.
- `.github/workflows/codeql.yml` is CodeQL advanced setup (default setup is off). It analyses `actions`, `javascript-typescript` and `rust` on every PR; `swift` (macOS) only when a PR touches `apps/helper/` or the workflow, and on every push to `main` and weekly; other PRs upload an empty `/language:swift` result from Linux, because code scanning blocks a PR that lacks a configuration `main` has. The ruleset's `code_scanning` rule reads its results.
- Workflow edits: pin actions to a full SHA with a `# vX.Y.Z` comment, `persist-credentials: false` on checkout, least-privilege `permissions`.

## Scripts and install

- `scripts/` run directly under Node, erasable TypeScript only (see `scripts/AGENTS.md`).
- `postinstall` runs schema codegen. Dependency versions must be exact (`check:versions`).

## Owner-only

- `infra/secrets` is denied to agents. Never run or load the live stack, LaunchAgents or `pnpm install:file-helper` on the owner's host.

## Releases

No release automation (removed in f2d1137; last tag v0.0.1). Do not add a release workflow, tag, or bump versions unprompted. Use the `release` skill.
