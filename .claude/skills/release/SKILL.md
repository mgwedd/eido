---
name: release
description: Manual release and deploy checklist for Eido (no automation exists). Use when asked to cut a release, tag a version, build and pin the file helper, or deploy a new build to the owner's Mac.
---

# Release (manual)

No release pipeline exists (removed in f2d1137; `CHANGELOG.md` stops at v0.0.1). Nothing is signed or published. A release is: green `main`, a file-helper rebuild and pin, and a manual deploy on the owner's Mac. Do not invent workflows or publish steps. Steps marked owner are never run by an agent.

## 1. Preflight

- Clean tree at current `origin/main`, in a worktree (`.claude/rules/git-workflow.md`).
- `pnpm install --frozen-lockfile`, then `pnpm verify --full` (the CI run; it includes `check:invariants`).
- From `packages/gate/native/file-helper`: `cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked`
- Latest `CI` run on `main` is green, including every `gate tests` and `file helper` job: `gh run list --branch main --limit 3`.

## 2. Version and tag (not used)

Decided 2026-11-25 (#754): no versions or tags for now. There is one host and deploys come from `main`, so the deployed commit SHA is the version. Revisit when there is a second host or an outside user. Root `package.json` stays `0.0.1`; `check:versions` covers dependency pins, not this.

If the owner asks for a version anyway: bump `package.json`, add a `## [x.y.z] - date` entry to `CHANGELOG.md` by hand, and land both in a PR titled `chore(release): vX.Y.Z`. Tag the merge commit (`git tag -a vX.Y.Z <sha> -m "vX.Y.Z"`) and push the tag only when asked. Never mark a change breaking on your own judgement.

## 3. File helper build and pin (owner, on the gate host)

Skip when nothing under `packages/gate/native/file-helper` changed. See `docs/local-files.md`, ADR 0006, #463.

```sh
pnpm install:file-helper /absolute/gate-owned/bin
```

Builds with `cargo build --release --locked`, copies the binary into a directory only the gate user can write (mode 0700; refused if group or others can write), writes `EIDO_FILE_HELPER_PATH` and `EIDO_FILE_HELPER_SHA256` to `stack.env` and starts the running parts of eido again (it prints the two settings where no `stack.env` takes them, as on the plane split); the gate refuses a stale pin, so re-run after every helper or toolchain change. On Windows, set gate/admin-only ACLs on the directory by hand. Measured 2026-11-25 (#754, macOS arm64, rustc from `rust-toolchain.toml`): three clean builds, from two target directories and a second source path, gave the same SHA-256, so a rebuild alone needs no re-pin. Treat a toolchain bump, a helper source change or an Xcode update as a re-pin.

## 4. Deploy (owner, on the Mac; `infra/README.md`)

1. Install it from the update card in the app, or run `git pull` on `main` and `pnpm stack:update`. Both build beside the running eido, try the new version on the databases and go back when it does not work (ADR 0024).
2. `pnpm stack:doctor` (read-only; exits 1 when something stops eido). Do what its `Next:` line says; `--fix` runs the safe repairs.
3. If the serve routes changed: `pnpm --filter @eido/infra serve-routes plan`, then `apply`, then `check`.
4. If backup code changed, re-render the backup LaunchAgent (`infra/README.md`, Backup, one-time setup step 3).

## 4a. Rollback

Decided 2026-11-25 (#754).

1. Take a fresh backup first (`infra/backup-restore.md`): databases are not versioned with the code.
2. Check out the previous deployed commit and run `pnpm stack:update --older`.
3. A schema change must stay readable by the previous commit; if a PR cannot promise that, it says so, and rolling back it needs a restore from the backup in step 1.

## 5. Post-deploy checks

- `pnpm stack:status` and `pnpm stack:doctor`: nothing stops eido.
- `pnpm --filter @eido/infra serve-routes check`: exactly the three routes on 8443, funnel off.
- On the phone, open `https://<host>.ts.net:8443/` and run `infra/device-smoke.md`.
- `pnpm --filter @eido/infra backup check` (newest snapshot under 36 hours).
- Logs: `~/Library/Logs/eido-dev/` (stack), `~/Library/Logs/eido/` (backup).
- Run the live isolation check on every deploy (owner, one command; decided 2026-11-25, #754): `sudo node scripts/check-isolation-live.ts` with the flags in `docs/isolation-tests.md`. It is the only check of the invariants on the real host and is not part of `pnpm verify`.
