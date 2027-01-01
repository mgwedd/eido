# packages/relay: agent instructions

Read the root `AGENTS.md` first, then this before working in the relay. Paths below are relative to `packages/relay`.

## What this is

An OAuth 2.1 relay that lets Claude's apps reach an MCP server on the owner's Mac (the agent) as a custom connector, while the agent opens no port: the agent dials out and long-polls. A relay fronts one agent, or several as a gateway (D-020). It runs on a Linux host or, usually, on the Mac in a hardened container inside its own Colima VM behind Tailscale Funnel.

It was split out of things-mcp-server (D-019) and brought into this repo as `@eido/relay`. Nothing agent-specific belongs here: it imports no other workspace package and none imports it (`//#check:deps`), and `packages/gate` imports neither express nor the MCP SDK.

## File map

| File                                           | Purpose                                                                                                                                                                                                                                                  |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `README.md`                                    | Overview, instances, commands                                                                                                                                                                                                                            |
| `docs/setup.md`                                | Install on the Mac or Linux, settings, which apps may connect                                                                                                                                                                                            |
| `docs/agent-protocol.md`                       | What an agent must do: token, poll, deliver                                                                                                                                                                                                              |
| `docs/moving-over.md`                          | Moving a relay here from the old checkout, and the Things and eido relays into one gateway, with rollbacks                                                                                                                                               |
| `SECURITY.md`                                  | Threat model                                                                                                                                                                                                                                             |
| `DECISIONS.md`                                 | Why each design point is as it is. **Read before refactoring.**                                                                                                                                                                                          |
| `src/relay/config.ts`                          | Settings (`MCP_RELAY_*`, legacy `THINGS_RELAY_*` accepted by `relayEnv`), credential files                                                                                                                                                               |
| `src/relay/oauth.ts`                           | OAuth provider: registration allowlist, PKCE codes, token rotation, audience and scope checks, digested client secrets                                                                                                                                   |
| `src/relay/store.ts`                           | The state file: clients and refresh tokens, saved whole or not at all, set aside when damaged (D-024)                                                                                                                                                    |
| `src/relay/consent.ts`                         | Consent page and passphrase lockout                                                                                                                                                                                                                      |
| `src/relay/hub.ts`                             | Switchboard between `/mcp` requests and one agent's long poll                                                                                                                                                                                            |
| `src/relay/gateway.ts`                         | Gateway: answers `initialize`, merges upstreams' tools under prefixes, routes calls, enforces per-upstream scopes, re-lists on connect, drop and `list_changed`, answers `relay__status` (D-023), gives late agents' instructions with an answer (D-025) |
| `src/relay/server.ts`                          | The two HTTP apps: public (OAuth, `/mcp`) and agent (`/agent/poll`, `/agent/deliver`)                                                                                                                                                                    |
| `src/relay/cli.ts`                             | `mcp-relay serve`, `mcp-relay hash-passphrase`                                                                                                                                                                                                           |
| `src/relay-transport.ts`                       | TypeScript agent client (an MCP SDK `Transport`)                                                                                                                                                                                                         |
| `deploy/macos/install.sh`                      | Builds the bundle, then installs, updates or moves here one relay instance on the Mac; goes back to the old version if the new one does not answer, and removes superseded images if it does                                                             |
| `deploy/macos/common.sh`                       | Per-instance names, settings and helpers shared by the scripts                                                                                                                                                                                           |
| `deploy/macos/`                                | Dockerfile, compose file, the watchdog that keeps the VM and the relay up and its LaunchAgent template, status, logs, memory, uninstall                                                                                                                  |
| `deploy/mcp-relay.service`, `deploy/Caddyfile` | Linux host                                                                                                                                                                                                                                               |
| `build.ts`                                     | Bundles the relay and its libraries into `dist/mcp-relay.mjs`, the one file the container copies; the same bytes from any checkout                                                                                                                       |
| `deploy/container-check.sh`                    | CI builds the image, starts it with made-up credentials and expects a 401                                                                                                                                                                                |
| `src/test/*.test.ts`                           | Vitest; shell scripts are tested with stand-in commands                                                                                                                                                                                                  |

## Commands

From the repo root:

```sh
pnpm turbo run typecheck lint test --filter=@eido/relay   # with the 90% coverage thresholds
pnpm --filter @eido/relay build                           # dist/mcp-relay.mjs
```

Never run the installer, Colima, Docker or launchctl on the owner's Mac from an agent session.

## What to NEVER do

1. **Never log or store message bodies, tokens, passphrases or their hashes.** Log events and status codes only.
2. **Never store a credential in the clear.** Tokens are SHA-256, client secrets `sha256:<hex>`, the passphrase scrypt. Compare in constant time.
3. **Never loosen registration.** Dynamic client registration only for redirect URIs on `MCP_RELAY_REDIRECT_URIS`; a client whose URI leaves the list is cut off. Tokens are bound to this relay's `/mcp` and carry only its scope.
4. **Never bind the agent listener to a wildcard address**, or to anything but loopback, a tailnet address, or the container's own interface when published on loopback only. Never set trust proxy to `true`.
5. **Never weaken the container**: non-root, read-only root, all capabilities dropped, no-new-privileges, no host mounts, ports on `127.0.0.1` only, a VM started with `--mount none`. TLS ends on the Mac (Funnel), never at a third party.
6. **Never let a grant reach an agent it does not cover.** A relay with one agent serves only that agent; a gateway serves several only as upstreams with their own token, queue and scope, and filters `tools/list` and `tools/call` by the token's scopes (D-020). Never let two instances share a VM, volume, port or Funnel port.
7. **Never source a settings file** in the shell scripts; read single keys with `mmr_setting`.

## What to ALWAYS do

1. A change to OAuth, the gate or a script gets a test that fails without it.
2. Error messages say what to run to fix the problem.
3. A new setting gets an `MCP_RELAY_` name, appears in `docs/setup.md`, and is read through `relayEnv` so the legacy name keeps working.

## Conventions

- The container runs Node 22, so the bundle targets it and the relay uses nothing newer; the repo's tools run on Node 24.
- The repo's shared TypeScript and ESLint settings, and its Prettier style.
- Runtime dependencies: the MCP SDK, express and zod (an SDK peer), at exact versions.
- Bash scripts: `set -euo pipefail`, pass `bash -n`, support `DRY_RUN=1` where they change things.
- The image installs and compiles nothing: a new library goes in `package.json` and `build.ts` bundles it.
