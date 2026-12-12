# The eido relay

Lets Claude reach eido as a custom connector, the way it reaches Things (#1186, [ADR 0018](../../docs/adr/0018-remote-assistant-connector.md)). It is one instance of [mac-mcp-relay](https://github.com/mgwedd/mac-mcp-relay), the relay that also serves Things, in its own container and Colima VM, published with Tailscale Funnel on port 10000. The scripts here run mac-mcp-relay's with eido's settings. The gate dials out to it on 127.0.0.1; nothing new listens on the gate.

Claude sees only the surfaces you turn on, and every change it asks for waits in eido's approval queue for your passkey.

## Setup

1. Clone mac-mcp-relay, for example to `~/src/mac-mcp-relay`, and set up Tailscale as its `docs/setup.md` says.
2. In `stack.env`, set:

   ```
   EIDO_ASSISTANT_RELAY_URL=http://127.0.0.1:23927
   EIDO_ASSISTANT_SURFACES=status
   ```

   Add `things`, `calendar_busy`, `reminders` or `proposals`, separated by commas, when you want them. Then re-run the host setup so pf lets the gate reach that port, and restart the gate.

3. Link the gate. This prints a SHA-256; the token stays in the gate's vault:

   ```
   pnpm stack:gate assistant-link
   ```

4. Install the relay, as yourself:

   ```
   infra/assistant-relay/install.sh --relay-src ~/src/mac-mcp-relay --agent-token-hash <hash>
   ```

   Choose a passphrase different from the Things relay's. Later runs need only `--relay-src`. If an earlier version of this script installed the relay, this one takes it over with its clients, tokens and passphrase, and `infra/assistant-relay/relay.env` can be deleted. That version granted the Things relay's default scope, so remove and add the Claude connector once afterwards. The gate log shows `assistant.connected` within a minute.

5. The installer offers to turn on Funnel. To do it later:

   ```
   tailscale funnel --bg --https=10000 27491
   ```

6. In Claude, add a custom connector with `https://<this-mac>.<tailnet>.ts.net:10000/mcp` and sign in with the passphrase.

## Turning it off

- `tailscale funnel --https=10000 off` makes it private again.
- `infra/assistant-relay/uninstall.sh --relay-src ~/src/mac-mcp-relay` stops it; `--purge` also deletes its data.
- `deploy/macos/relay-status.sh --instance eido` and `relay-logs.sh --instance eido`, in mac-mcp-relay, show how it is doing.
- Unset `EIDO_ASSISTANT_RELAY_URL` and restart the gate to stop the gate dialling it.
