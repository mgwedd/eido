# The MCP relay (`@eido/relay`)

Lets Claude's web, desktop and mobile apps reach an MCP server that runs on your Mac, as a custom connector, without the MCP server opening a port.

The relay is an OAuth 2.1 server in front of one MCP server (the agent), or, as a gateway, in front of several. Claude registers with it, you approve on its consent page with a passphrase you set, and Claude gets a token for `/mcp`. The agent dials out to the relay and long-polls for MCP messages, so it never accepts a connection. The relay forwards those messages without reading them, and holds only hashes of its credentials.

```
Claude ──HTTPS──▶ Tailscale Funnel ──▶ relay container ◀──long poll── agent (your MCP server)
                  (TLS ends on the Mac)  (in its own VM)                (a LaunchAgent, no port)
```

**Status:** alpha. Split out of [things-mcp-server](https://github.com/mgwedd/things-mcp-server), which still has the Things agent.

## Is it Mac-specific?

The relay itself is a small Node service that runs on any Linux host; `deploy/mcp-relay.service` and `deploy/Caddyfile` run it there. What is Mac-specific is `deploy/macos/`: it runs the relay on the Mac itself, in a hardened container inside its own [Colima](https://github.com/abiosoft/colima) VM, started at login by a LaunchAgent and published with [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel). The agents behind it are whatever they are; the Things one needs a Mac because Things does.

## One gateway, or one relay per MCP server

A relay can front one MCP server, or several as a **gateway** (DECISIONS.md D-020). A gateway gives Claude one connector whose tools come from every agent behind it, each prefixed with its agent's name (`things__list_todos`, `eido__...`):

- Each agent (an _upstream_) has its own agent token and its own queue, and its tools are found live: when it connects, when it says its tools changed (`notifications/tools/list_changed`), and when it drops. Claude is told the list changed.
- Each upstream is its own OAuth scope. The consent page has a box per upstream, and a token only lists and calls the tools of the upstreams you ticked. An upstream can also ask for its own second passphrase.
- What the upstreams share: one container, VM, Funnel port and public address, one set of registered clients, and the main passphrase. SECURITY.md says what that means.

On the Mac, each relay is an instance with a name. The suggested layout is one gateway:

| Instance | Funnel port | Local ports (public, agent) | Upstreams (scopes) |
| -------- | ----------- | --------------------------- | ------------------ |
| `mac`    | 443         | 27481, 23917                | `things`, `eido`   |

Relays with one agent each still work (`things` on 443 with scope `things`, `eido` on 10000 with scope `eido`), and `docs/moving-over.md` turns them into one gateway. Funnel serves ports 443, 8443 and 10000 only, so one Mac can publish three relays.

## Setup

Steps are in [docs/setup.md](docs/setup.md). In short, on the Mac, in `packages/relay` (the installer builds the relay itself):

```sh
deploy/macos/install.sh --instance things --public-port 27481 --agent-port 23917 \
  --service-name Things --consent-purpose "read and change your Things to-dos" --scope things \
  --agent-token-hash <the agent's token hash>
```

Then add `https://<your-mac>.<tailnet>.ts.net/mcp` as a custom connector in Claude.

Moving a relay installed from the old mac-mcp-relay checkout, or putting the Things and eido relays into one gateway: [docs/moving-over.md](docs/moving-over.md).

Writing an agent: [docs/agent-protocol.md](docs/agent-protocol.md). `src/relay-transport.ts` is a TypeScript client for it.

## Commands

The installer builds the one file it copies into the image. To build or test it by hand, at the repo root (Node 24 and pnpm, as for eido):

```sh
pnpm install --frozen-lockfile
pnpm --filter @eido/relay build                    # writes packages/relay/dist/mcp-relay.mjs
pnpm turbo run typecheck lint test --filter=@eido/relay
```

In `packages/relay`:

```sh
deploy/macos/relay-status.sh --instance things     # every part's state
deploy/macos/relay-logs.sh --instance things --follow   # the relay's log
deploy/macos/uninstall.sh --instance things        # stop it; --purge also deletes its data
```

`update.sh` is how changes reach a running Mac (`pnpm relay:update` at the repo root). The relay and eido are this one checkout. It pulls it and the Things one (`../things-mcp-server` unless `--things` says otherwise), stops before restarting anything if a pull fails, builds the relay and restarts it with the settings it already has only when its bundle, image files, settings or credentials changed (going back to the old version, and stopping, if the new one does not answer), runs each agent's own updater (things-mcp-server's `deploy/macos/update-agent.sh`, eido's `pnpm stack:update`), and ends with `relay-status.sh`. `--no-pull` uses the checkouts as they are.

An update inside eido's app does not touch the relay, which runs in its own VM and is the way in from outside (ADR 0018). eido shows a notice when the relay was built from another version than its own.

## Security

The threat model is in [SECURITY.md](SECURITY.md) and the reasoning in [DECISIONS.md](DECISIONS.md). In short: the relay holds hashes only, runs non-root and read-only with every capability dropped in a VM that shares no folders, answers only Anthropic's addresses on machine-facing routes, and lets in only OAuth clients whose redirect URI is on its allowlist.
