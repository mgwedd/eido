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

The steps below set up the whole stack on the Mac that will host Eido. Run them yourself in a terminal at the repo root, on an up-to-date `main`. Secrets are typed at prompts only: never put one on a command line, in a file or in a log. Details and the optional steps (backup, other accounts) are in [infra/README.md](infra/README.md) and [infra/connectors.md](infra/connectors.md).

### Before you start

- A Mac with FileVault on, Tailscale signed in with MagicDNS and HTTPS certificates enabled for the tailnet, and the Xcode command line tools (`xcode-select -p`).
- Node 24 and pnpm 10, as in the quickstart.
- A new password for the gate keychain, saved in your password manager. Step 3 asks for it.
- The phone that will hold your passkey, on the same tailnet.
- About 6 GB of free disk for the default model, a 5.2 GB file. The larger ones are 12 to 22 GB.

### Core stack

1. Check the prerequisites and fix anything it names:

   ```bash
   node infra/prereq/bin.ts
   ```

2. Check the host baseline (read only). Expect `ok:` lines for FileVault and Tailscale. A MagicDNS failure is fixed with `tailscale set --accept-dns=true`.

   ```bash
   pnpm --filter @eido/infra host check
   ```

3. Bootstrap. This installs dependencies, builds llama.cpp, creates the gate keychain, writes `stack.env`, starts the stack, installs the `com.eido.stack` LaunchAgent and prints a single-use passkey enrolment code.

   ```bash
   pnpm stack:bootstrap
   ```

   It asks for the gate keychain password, a contact address for web push (`EIDO_PUSH_VAPID_SUBJECT`, a `mailto:` value) and the Gmail and Drive client IDs (press Enter to skip them). The enrolment code expires after 10 minutes.

4. Confirm web (3000), core (8789), the gate (8791) and the supervisor are running:

   ```bash
   pnpm stack:status
   ```

5. Run the doctor and fix what it reports. If `apps/web/.env.local` sets any `AUTH0_*` key, it requires all six of `AUTH0_DOMAIN`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET`, `AUTH0_SECRET`, `APP_BASE_URL` (`https://<host>.ts.net:8443`) and `EIDO_OWNER_EMAIL`.

   ```bash
   pnpm stack:doctor
   ```

6. Check the `tailscale serve` routes. Expect the routes on :8443 to match and Funnel to be off.

   ```bash
   pnpm --filter @eido/infra serve-routes check
   ```

7. Enrol your passkey: on the phone, open the printed `https://<host>.ts.net:8443/enroll` and type the code. `pnpm stack:gate enrol-code` issues a new code if it expired, and `pnpm stack:gate passkeys` lists what is enrolled.

The stack now runs and starts at login. Download the model on the AI model card (`/?open=model`).

### Proton Mail and Calendar

1. Install Proton Mail Bridge in `/Applications` and turn its own "start at login" setting off.
2. Log in once in Bridge's CLI. At its prompt run `login`, then `info` (note the username, ports and Bridge password it prints), then `exit`.

   ```bash
   "/Applications/Proton Mail Bridge.app/Contents/MacOS/bridge" --cli
   ```

3. Install the Bridge LaunchAgent:

   ```bash
   pnpm --filter @eido/infra bridge plan
   pnpm --filter @eido/infra bridge install
   ```

4. Store the Bridge password in the gate vault. Each command asks for it at a prompt; the gate pins the connector's reviewed manifest the first time it is connected.

   ```bash
   pnpm stack:gate connect proton-mail
   pnpm stack:gate connect proton-calendar
   ```

5. Add the settings to `~/Library/Application Support/eido-dev/stack.env` (no password among them), then restart with `pnpm stack:stop` and `pnpm stack:prod`:

   ```
   EIDO_BRIDGE_HOST=127.0.0.1
   EIDO_BRIDGE_IMAP_PORT=<from info>
   EIDO_BRIDGE_SMTP_PORT=<from info>
   EIDO_BRIDGE_USERNAME=<from info>
   EIDO_PROTON_USERNAME=<the same address>
   ```

6. Pin Bridge's certificate. Export the public certificate from Bridge's settings to `bridge-cert.pem`, compute its digest, add `EIDO_BRIDGE_CERT_PATH` (an absolute path) and `EIDO_BRIDGE_CERT_SHA256` to `stack.env`, and restart again.

   ```bash
   openssl x509 -in bridge-cert.pem -outform DER | shasum -a 256
   ```

7. Check. Bridge must listen on 127.0.0.1 only.

   ```bash
   pnpm --filter @eido/infra bridge health
   pnpm --filter @eido/infra bridge status
   lsof -nP -iTCP -sTCP:LISTEN | grep -i bridge
   ```

### Undo

`pnpm stack:stop` then `pnpm stack:uninstall` stops the stack and removes its LaunchAgent; neither removes the serve routes or the keychain. `pnpm --filter @eido/infra bridge uninstall` removes the Bridge agent.

## Layout

```
packages/schemas       JSON Schema source of truth for intents and extractions
packages/gate          tokens, policy, executor, audit (strict dependency allowlist)
packages/core          connectors, sync, index, context assembly, inference queue
packages/ui            shadcn/ui components (presentational)
packages/proton-drive  reads a shared Proton Drive folder, in a process the gate starts
packages/proton-crypto the reading half of @protontech/crypto, for the Proton Drive SDK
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
