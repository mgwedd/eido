# The eido relay

Lets Claude reach eido as a custom connector, the way it reaches Things (#1186, [ADR 0018](../../docs/adr/0018-remote-assistant-connector.md)). It is a second copy of the [things-mcp-server](https://github.com/mgwedd/things-mcp-server) relay, in its own container and Colima VM, published with Tailscale Funnel on port 10000. The gate dials out to it on 127.0.0.1; nothing new listens on the gate.

Claude sees only the surfaces you turn on, and every change it asks for waits in eido's approval queue for your passkey.

## Setup

1. Make sure your things-mcp-server checkout has `THINGS_RELAY_SERVICE_NAME` (its PR #19).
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
   infra/assistant-relay/install.sh --relay-src ~/path/to/things-mcp-server --agent-token-hash <hash>
   ```

   Choose a passphrase different from the Things relay's. The gate log shows `assistant.connected` within a minute.

5. When you want Claude to reach it:

   ```
   tailscale funnel --bg --https=10000 27491
   ```

6. In Claude, add a custom connector with `https://<this-mac>.<tailnet>.ts.net:10000/mcp` and sign in with the passphrase.

## Turning it off

- `tailscale funnel --https=10000 off` makes it private again.
- `infra/assistant-relay/uninstall.sh` stops it; `--purge` also deletes its data.
- Unset `EIDO_ASSISTANT_RELAY_URL` and restart the gate to stop the gate dialling it.
