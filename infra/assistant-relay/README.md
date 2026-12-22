# The eido relay

Lets Claude reach eido as a custom connector, through the same connector as Things (#1186, [ADR 0018](../../docs/adr/0018-remote-assistant-connector.md)). eido is one upstream of this Mac's relay gateway, a [mac-mcp-relay](https://github.com/mgwedd/mac-mcp-relay) instance (named `mac`) that also serves Things. The gateway gives each upstream its own agent token, queue and OAuth scope, and Claude sees eido's tools as `eido__*`. The scripts here run mac-mcp-relay's with eido's settings. The gate dials out to the gateway on 127.0.0.1; nothing new listens on the gate.

Claude sees only the tools you leave on, and every change it asks for waits in eido's approval queue for your passkey unless you signed that tool to follow your own permission tiers.

## Setup

1. Clone mac-mcp-relay next to the eido checkout, for example to `~/dev/mac-mcp-relay` beside `~/dev/eido`, set up Tailscale as its `docs/setup.md` says, and install the gateway as its `docs/moving-over.md` says (step 2).
2. In `stack.env`, set:

   ```
   EIDO_ASSISTANT_RELAY_URL=http://127.0.0.1:23917
   ```

   `23917` is the gateway's agent port. Choose what Claude sees on the phone, in Settings, Claude access (ADR 0019): every planning tool is on by default and every change waits for your passkey unless you set that tool to follow your permission tiers. `EIDO_ASSISTANT_SURFACES` is an optional ceiling on the Mac; leave it unset to let the signed table decide. With the login stack, restart it. In split mode, pf must also let the gate reach that port: run `host plane plan` again and apply the script ([plane-split.md](../plane-split.md#update), "Update"), which restarts the gate.

3. Add eido to the gateway, as yourself:

   ```
   infra/assistant-relay/install.sh --relay-src ~/dev/mac-mcp-relay
   ```

   If eido had a relay of its own on this Mac, the gateway takes it over: it stops it and keeps its agent token, and keeps its passphrase as a second one for eido. It offers to turn off Funnel on port 10000, which nothing answers any more. If there was no eido relay, run `pnpm stack:gate assistant-link` first (it prints a SHA-256; the token stays in the gate's vault) and add `--agent-token-hash <hash>`. Add `--upstream-passphrase` to choose an eido passphrase now. Later runs need only `--relay-src`. The gate log shows `assistant.connected` within a minute.

4. In Claude, remove the old eido connector (the one ending `:10000/mcp`) if you had one. On the Things connector, `https://<this-mac>.<tailnet>.ts.net/mcp`, disconnect and connect again, and tick eido on the sign-in page.

5. Turn on the connectors whose tools you want Claude to see. Things and calendar tools are offered only while eido's own Things and Apple Calendar & Reminders connectors are on; run each once, as the gate user:

   ```
   pnpm stack:gate connect things
   pnpm stack:gate connect apple-eventkit
   ```

   Calendar and reminders first need the Eido Helper: run `pnpm install:eventkit-helper`, put the two lines it prints in `stack.env`, run `pnpm install:eventkit-helper --authorize` and allow `eido-helper` when macOS asks, and restart the stack. Without it, `connect apple-eventkit` stops and says the Helper is missing.

   Each prints the connector's health. `healthy` means it worked; `auth_failed` means macOS refused access, so allow it under System Settings, Privacy & Security (Automation for Things, Calendars and Reminders for the Helper) and run it again.

When you sign a new access table, turn a connector on or off, or the gate restarts, it tells the gateway its tool list changed within a poll, and the gateway passes that on to Claude.

## Updating

From the mac-mcp-relay checkout, as yourself:

```
deploy/macos/update.sh --eido ~/dev/eido
```

It pulls both checkouts, rebuilds and restarts the gateway, runs `pnpm stack:update` in the eido checkout and checks the relay's status. `--eido` may be left out when the eido checkout is `../eido`, next to mac-mcp-relay.

In split mode `pnpm stack:update` restarts web only. Unless the gate and core were already applied from the checkout's commit, it exits non-zero, so `update.sh` reports that eido did not update. Update them with the plane plan ([plane-split.md](../plane-split.md#update), "Update").

## Turning it off

- `infra/assistant-relay/uninstall.sh --relay-src ~/dev/mac-mcp-relay` takes eido off the gateway. Things keeps working, and sign-ins lose eido when the gateway restarts.
- `deploy/macos/relay-status.sh --instance mac` and `relay-logs.sh --instance mac`, in mac-mcp-relay, show how it is doing.
- Unset `EIDO_ASSISTANT_RELAY_URL` and restart the gate to stop the gate dialling it.

## eido's own relay

Before the gateway, eido had a relay of its own: instance `eido`, Funnel port 10000, local ports 27491 and 23927. It is the rollback (mac-mcp-relay's `docs/moving-over.md`, "Rolling back"):

```
infra/assistant-relay/install.sh --relay-src ~/dev/mac-mcp-relay --own-relay
infra/assistant-relay/uninstall.sh --relay-src ~/dev/mac-mcp-relay --own-relay [--purge]
```

Point `EIDO_ASSISTANT_RELAY_URL` at `http://127.0.0.1:23927` again first. Its connector is `https://<this-mac>.<tailnet>.ts.net:10000/mcp`.
