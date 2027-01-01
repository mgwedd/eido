# Eido

<img width="1035" height="727" alt="Screenshot 2026-10-18 at 5 06 48 PM" src="https://github.com/user-attachments/assets/b81ae418-718e-4daf-9dcd-e2e5d457fc2a" />

A private, local-first executive assistant for your Mac. It reads your mail, calendar and files, proposes actions, and changes nothing outside without your yes or a rule of yours.

- **Local inference.** Eido's own model runs on your machine. It asks no hosted model unless you sign for it.
- **You say who gets what.** One set of rules covers mail, texts, money, documents, calendar and to-dos, for a remote assistant and for Eido itself. A remote assistant gets nothing until you connect one, and then only your to-dos and calendar, with private details hidden, until you set rules. Opening access takes your passkey, and closing it never does ([ADR 0023](docs/adr/0023-access-rules.md)).
- **One door for writes.** Only the gate (`packages/gate`) holds credentials and executes external writes.
- **Reachable from your devices.** The web app runs on the Mac behind Tailscale, with no public surface. Eido for iPhone is the same chat as a native app, and approves with Face ID ([how to put it on your iPhone](apps/ios/README.md)).

> Status: early build. The web app and the iPhone app are one chat, with a card for each part of eido; features are tracked as GitHub issues (start with the MVP epic, #5). Host hardening (vault, service supervision, sandboxing) is built Mac-first.

## How approvals work

Eido proposes an action as an intent. Your rules say whether it is refused, waits for you or runs. What tells nobody else and can be undone takes a tap, or runs without asking where your rules let it. What others see, or what cannot be undone, waits until you sign it with a passkey, or with Face ID in the iPhone app, and only then does the gate execute it. The one exception is an email your rules let a remote assistant send, after fixed checks. Every step is recorded in an append-only audit log.

## Quickstart

Requires Node 24 (`.node-version`) and pnpm 10 (pinned by `packageManager`; run `corepack enable`).

```bash
pnpm install --frozen-lockfile
pnpm --filter @eido/web dev      # web app at http://localhost:3000
pnpm turbo run typecheck lint test
pnpm verify                      # everything CI runs: tests plus boundary, allowlist, secret, exact-version and format checks
```

## Run it on your Mac

You need a Mac with Node 24, [Tailscale](https://tailscale.com/download) signed in on the Mac and on your phone, and Apple's command line tools (`xcode-select --install`). Run this at the repo root:

```bash
node infra/prereq/bin.ts
pnpm stack:bootstrap
```

The first command makes sure that `pnpm` runs. The second does everything else that needs a terminal: it installs eido's parts, makes a keychain of eido's own, starts eido and has the Mac start it at every login. It asks one thing, a new password for that keychain; save it in your password manager. If it stops, it says why. Run it again and it goes on from there.

It ends with one line: an address to open on your phone and a code to type there. The rest is in the app, which shows each step when you want it: the AI model, mail, calendars, files, alerts, backups and Claude.

If something looks wrong, now or later:

```bash
pnpm stack:doctor         # what is wrong, what it means and the one next step for each
pnpm stack:doctor --fix   # also repairs what eido can repair by itself
```

`pnpm stack:stop` stops eido, and `pnpm stack:uninstall` keeps the Mac from starting it at login. Neither removes the keychain or eido's address. Secrets are typed at prompts only: never put one on a command line, in a file or in a log.

How each part works, its settings and the terminal route to every step are in [infra/README.md](infra/README.md) and [infra/connectors.md](infra/connectors.md).

## Layout

```
packages/schemas       JSON Schema source of truth for intents and extractions
packages/gate          tokens, policy, executor, audit (strict dependency allowlist)
packages/core          connectors, sync, index, context assembly, inference queue
packages/ui            shadcn/ui components (presentational)
packages/proton-drive  reads a shared Proton Drive folder, in a process the gate starts
packages/proton-crypto the reading half of @protontech/crypto, for the Proton Drive SDK
packages/relay         OAuth relay for Claude's connector, in its own container
packages/eslint-config shared ESLint config
packages/typescript-config shared tsconfig bases
apps/web               Next.js + shadcn/ui PWA, dark by default
apps/ios               Eido for iPhone (SwiftUI): the chat, its cards and approvals with Face ID
apps/helper            Eido Helper (Swift): EventKit, Messages and file helpers
services/              Python services for later waves: placeholder
infra/                 stack, host, Tailscale and llama-server (@eido/infra)
fixtures/              test fixtures, including the boundary-violation fixture
docs/adr/              architecture decision records
scripts/               repo checks (gate allowlist, secret scan, boundary fixture, exact versions)
```

## Contributing

Work is issue-driven and worktree-driven: pick an issue, assign yourself, and work in your own worktree. Read [AGENTS.md](AGENTS.md) and the rules in `.claude/rules/` first. Commits and PR titles follow Conventional Commits.

Turborepo telemetry: set `TURBO_TELEMETRY_DISABLED=1` in CI, and run `pnpm turbo telemetry disable` on your machine.

Add shadcn components with `pnpm dlx shadcn@latest add <component> -c apps/web`.

## License

Source-available, not open source. You can download and run official releases and read the code; forking and redistribution are not permitted. See `LICENSE` and `NOTICE`.
