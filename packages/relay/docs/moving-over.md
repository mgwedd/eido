# Moving a relay over

Two moves are described here: [to this checkout](#from-the-old-mac-mcp-relay-checkout), for a relay already installed from the old `mac-mcp-relay` checkout, and [into one gateway](#the-things-and-eido-relays-into-one-gateway), for two relays that are still separate.

## From the old mac-mcp-relay checkout

The relay's code now lives in eido, in `packages/relay`. The installer here sees that a relay's LaunchAgent runs it from another checkout and moves the install over.

- **What stays:** the Colima VM, both volumes (so registered clients, refresh tokens, credential hashes and the passphrases), the agent tokens, the ports, the instance name, the public address and the Funnel setting. Nobody signs in again.
- **What changes:** the LaunchAgent `com.mac-mcp-relay.<name>.colima` now runs the watchdog in this checkout, the relay's settings are copied to `deploy/macos/instances/<name>/` here, and the image is built from the code here. The container is replaced once, which ends open MCP sessions; Claude connects again by itself.
- **The old checkout** is only read. Leave it where it is until you are sure.

On the Mac, as yourself, with Node 24 and pnpm:

```sh
git clone git@github.com:mgwedd/eido.git ~/src/eido   # or: git -C ~/src/eido pull
cd ~/src/eido && corepack enable
DRY_RUN=1 packages/relay/deploy/macos/install.sh --instance mac   # shows every step, changes nothing
packages/relay/deploy/macos/install.sh --instance mac
packages/relay/deploy/macos/relay-status.sh --instance mac
```

Repeat the two install commands for each other instance that is still in use (`eido` or `things`, if you kept one apart). Use your eido checkout: its folder is where the relay runs from afterwards, and it must not be one of eido's own version copies under `app/`.

If the relay does not build, or the new version does not answer, the installer leaves or puts back the old one: the old image runs with its old settings and the LaunchAgent points at the old checkout again.

From then on, update with `packages/relay/deploy/macos/update.sh` (or `pnpm relay:update`) in the eido checkout, not with the old checkout's `update.sh`.

### Rolling back

Run the old checkout's installer again. It reads its own settings, which were not touched, points the LaunchAgent back at itself, builds its image and replaces the container. The VM and volumes are the same ones.

```sh
cd ~/src/mac-mcp-relay
deploy/macos/install.sh --instance mac
deploy/macos/relay-status.sh --instance mac
```

A setting you changed after the move is not in the old checkout: pass it again.

## The Things and eido relays into one gateway

Today Things and eido each have a relay: Things on Funnel port 443 (local ports 27481 and 23917), eido on 10000 (27491 and 23927). This moves both behind one gateway, instance `mac`, on Things' ports and address (DECISIONS.md D-020). Claude then has one connector whose tools are `things__*` and `eido__*`.

It works however the old relays were installed: by the `install-relay.sh` that used to be in things-mcp-server, by eido's `infra/assistant-relay/install.sh`, or by this repo as instances `things` and `eido`.

- **What carries over from Things:** its registered clients and refresh tokens, its passphrase (which becomes the gateway's) and its agent token. The Things agent (`com.thingsmcp.relay`) dials the same port with the same token, and Claude's Things connector keeps working without a new sign-in.
- **What carries over from eido:** its agent token, and its passphrase as a second one the consent page asks for before it grants eido. Its sign-ins don't: Claude signs in to the gateway once more to add eido.
- **What the takeover leaves alone:** the old relays' VMs, volumes and images. It only stops them, which is what makes the rollback simple.

All commands run on the Mac, as yourself.

### 1. Get the relay

```sh
git clone git@github.com:mgwedd/eido.git ~/src/eido   # or: git -C ~/src/eido pull
cd ~/src/eido
corepack enable
cd packages/relay
```

Any folder works; `~/src/eido` below stands for wherever you cloned it. The commands run in `packages/relay` unless they start with `infra/`. Keep it there afterwards: each relay's settings live in its `deploy/macos/instances/`, and the LaunchAgent that restarts the VM runs `deploy/macos/relay-watchdog.sh` from it.

### 2. Things becomes the gateway's first upstream

```sh
deploy/macos/install.sh --instance mac --public-port 27481 --agent-port 23917 --funnel-port 443 \
  --service-name "this Mac" --import-from things \
  --upstream-label Things --upstream-purpose "read and change your Things to-dos"
```

It stops the Things relay (its VM, and the LaunchAgent that kept it running: `com.thingsmcp.colima` or `com.mac-mcp-relay.things.colima`), copies what carries over into the new `mac-relay` VM, and starts the gateway on the same ports. Funnel on 443 already points at 27481, so it stays as it is. It doesn't touch `com.thingsmcp.relay`, the Things agent.

Check it:

```sh
deploy/macos/relay-status.sh --instance mac
deploy/macos/relay-logs.sh --instance mac --tail 30
```

Every status line should be OK, and the log should show the Things agent connected. A line like `refused GET /.well-known/oauth-protected-resource/mcp from 172.18.0.1` is the installer's own check from this Mac, which isn't on the allowlist; requests through Funnel carry the caller's address instead. Ask Claude for today's to-dos. The tools are now named `things__...`, so any per-tool permission you set in Claude for the old names may need setting again. If Claude still shows the old names, disconnect and reconnect the connector; your passphrase is the Things one.

### 3. eido becomes the second upstream

In eido, on the version whose `infra/assistant-relay/install.sh` joins the gateway:

1. In `stack.env`, point the gate at the gateway's agent port, then re-run the host setup so pf allows it, and restart the gate:

   ```
   EIDO_ASSISTANT_RELAY_URL=http://127.0.0.1:23917
   ```

2. Add eido to the gateway:

   ```sh
   infra/assistant-relay/install.sh
   ```

   If an eido relay is installed, it is taken over like Things: stopped, with its agent token and passphrase copied. The installer offers to turn off Funnel on port 10000, which nothing answers any more. If there was no eido relay, run `pnpm stack:gate assistant-link` first and add `--agent-token-hash <the hash it printed>`. Within a minute, `deploy/macos/relay-status.sh --instance mac` shows `upstream eido  connected` next to `upstream things  connected`.

3. In Claude, remove the eido connector (the one ending `:10000/mcp`). On the Things connector, disconnect and connect again, tick both Things and eido on the sign-in page, and enter the eido passphrase too. You can rename the connector to "this Mac".

### 4. Tidy up, once it works

The old relays' VMs and volumes are your rollback. When you're sure you won't need it:

```sh
colima delete things-relay
colima delete eido-relay
```

### Removing an old Things relay by hand

For a Things relay installed from things-mcp-server that you want gone without moving it over, or whose leftovers are still there. These commands need no script from that repo.

If it was **not** taken over, stop it first. Turn Funnel off only if 443 still belongs to it, not to a gateway:

```sh
tailscale funnel --https=443 off
launchctl bootout gui/$(id -u)/com.thingsmcp.colima
rm -f ~/Library/LaunchAgents/com.thingsmcp.colima.plist
```

Then, taken over or not, delete its VM. This takes its image, sign-ins and credential hashes with it, so you can no longer roll back to them:

```sh
colima delete things-relay --force --data
```

Its settings file, `deploy/macos/relay.env` in the things-mcp-server checkout it was installed from, can be deleted too. Leave `com.thingsmcp.relay` and the Keychain item `relay-agent-token`: they are the Things agent's, and the gateway uses them. (To remove the agent as well, run `make agent-uninstall` in things-mcp-server and `security delete-generic-password -s com.thingsmcp -a relay-agent-token`.)

### Rolling back the gateway

The old relays' volumes were only read, so each comes back as it was when the gateway took it over.

1. Remove the gateway, and answer **no** when it offers to turn off Funnel (the Things relay needs 443 back). `--purge` deletes only the gateway's own VM, volumes and settings, so its ports are free again; the old relays' are untouched.

   ```sh
   deploy/macos/uninstall.sh --instance mac --purge
   rm -f deploy/macos/instances/things/taken-over-by deploy/macos/instances/eido/taken-over-by
   ```

2. Start the Things relay again from this checkout, on its old ports. It picks up the `things-relay` VM and its volumes, however the relay was first installed, and the Things agent reconnects by itself:

   ```sh
   deploy/macos/install.sh --instance things --public-port 27481 --agent-port 23917 --funnel-port 443 \
     --service-name Things
   ```

3. For eido, set `EIDO_ASSISTANT_RELAY_URL=http://127.0.0.1:23927` again, re-run the host setup, restart the gate, and run `infra/assistant-relay/install.sh --own-relay`. Turn Funnel on 10000 back on if it doesn't offer to (`tailscale funnel --bg --https=10000 27491`), and add the eido connector again.

Sign-ins made through the gateway aren't in the old volumes, and the gateway rotated Things' refresh tokens as Claude used them, so expect to sign in to the Things connector again after a rollback.
