# 0013: The host is a Mac; Windows is a development and CI platform

Status: accepted (#455).
Related: ADR 0003, 0005, 0006

## Context

Epic #455 proposed that the host itself run on Windows as well as macOS, as a counterpart to #66 (macOS host and runtime). Its child issues were never opened: no Windows token vault, no Windows isolation model for the plane split, no private parser scratch, no login agent and no Windows host baseline exist, and none is scheduled.
What Windows does have is a development and test role. The gate and core use named pipes there. CI runs the gate tests on `windows-latest` and `macos-latest` (`gate-os` in `.github/workflows/ci.yml`) and the `@eido/infra` tests on `windows-latest`. The `windows-stack` workflow (`.github/workflows/windows-stack.yml`, #1109, part of #813) runs `pnpm stack:setup`, `pnpm stack:prod --no-serve --background`, `pnpm stack:status` and `pnpm stack:stop` on a `windows-latest` runner and checks the listeners on ports 3000, 8791 and 8789 while the stack is up and after it stops. That run uses the development file vault, has no Tailscale and no model, and leaves Gmail and the document parser off.
Eido's boundary rules rest on things only the Mac host provides: the macOS Keychain vault adapter (#67), separate OS users, sandbox profiles and pf rules for the plane split (ADR 0003, #70), `launchd` supervision, FileVault and the pinned Metal `llama-server` build. A Windows host would need an equal for each, designed and tested, before it could hold a real credential. Offering a host that lacks them would weaken the "tokens are read only by the gate" invariant on the platform where it is hardest to see.

## Decision

- **The host is a Mac.** The production stack, with real accounts, tokens and approvals, runs on the owner's Mac. The Mac-only pieces (#66, #79, #302, #303, #306) stay Mac-only, and nothing offers them elsewhere.
- **Windows is a development and CI platform.** A developer on Windows installs, builds, runs `pnpm verify` and the tests, and starts the stack with `pnpm stack:*` against synthetic data. CI keeps proving that on `windows-latest`: `gate-os`, the `@eido/infra` tests and `windows-stack`.
- **The development file vault is the only vault off macOS.** `pnpm stack:setup` turns it on (`EIDO_DEV_VAULT=1`), and `pnpm stack:doctor` says so. It is for synthetic development data. A Windows machine does not receive real credentials, so no production vault, ACL isolation or login agent is built for it.
- **Portable code stays portable.** Named pipes, Windows path handling and the cross-platform CI jobs stay, because they keep the Windows development path working. Code that checks only a Mac-specific control (owner and mode bits, `xattr`, `launchctl`) may refuse or skip on Windows, and says so.
- **Epic #455 is closed by this decision.** Its child items are not opened. A Windows host later needs a new ADR that supersedes this one and answers the questions the epic listed: the principal and isolation model, a vault adapter, private scratch and service supervision.

## Consequences

- Windows development keeps working and stays verified by CI. #813 stays open for a run on a real Windows machine, which is a development check, not a host claim.
- "On Windows" in the stack code and `infra/README.md` means a development machine. Messages that point at #455 (the doctor's vault and `stack.env` notes, and the login agent's "not on this platform yet") should point at this ADR instead; those files are not changed here.
- Issues that say "on the Mac" or "on the host" mean the Mac. There is no Windows variant of enrolment, connect or the Today Apple rows to design.
- Reversing this needs a new ADR, and the Windows work above built and tested first. It does not need a change to the gate allowlist or the boundary rules.
