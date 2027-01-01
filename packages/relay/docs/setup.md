# Setup

A relay lets Claude's web, desktop and mobile apps reach one MCP server (the agent) as a custom connector. Claude registers with the relay over OAuth, you approve on the relay's consent page with a passphrase you set, and Claude gets a token for `/mcp`. The agent dials out to the relay's agent port with a bearer token and long-polls for work; it never opens a port itself.

Run the relay on the Mac (Option 1, the usual way) or on a Linux host (Option 2). The threat model for both is in [SECURITY.md](../SECURITY.md), and the reasoning in [DECISIONS.md](../DECISIONS.md).

Before either, the agent needs an agent token. The agent creates it, keeps it (the Things agent keeps it in the Keychain) and gives you only its SHA-256 as 64 hex characters. For the Things agent, that is `node dist/scripts/relay-token.js` in things-mcp-server. [agent-protocol.md](agent-protocol.md) says what any agent has to do.

## Option 1: on the Mac

Each relay runs in a container (non-root, read-only, all capabilities dropped, no host folders, ports on `127.0.0.1` only) inside its own Colima VM that shares nothing from the Mac. Tailscale Funnel gives it a public HTTPS address and ends TLS on the Mac.

### Tailscale

1. Install the Tailscale app and its CLI. The Standalone app is recommended ([macOS variants](https://tailscale.com/docs/concepts/macos-variants)); turn on Settings > CLI integration > Install Now ([CLI on macOS](https://tailscale.com/kb/1080/cli?tab=macos)). Funnel needs 1.38.3 or later.
2. Sign in, and check with `tailscale status`.
3. In the admin console's DNS page, turn on MagicDNS and Enable HTTPS ([HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates)). Machine names appear in a public certificate log once HTTPS is on.
4. Funnel needs the `funnel` node attribute. The first `tailscale funnel` prints a link to approve it, or add it from the Access controls page with "Add Funnel to policy" ([Funnel](https://tailscale.com/docs/features/tailscale-funnel)).

Tailscale's docs disagree on whether the App Store and Standalone apps support Funnel. If yours refuses, the open source `tailscaled` is the fallback ([tailscaled on macOS](https://github.com/tailscale/tailscale/wiki/Tailscaled-on-macOS)); don't run two variants at once.

### Install a relay

Needs [Homebrew](https://brew.sh); the installer offers to install Colima, Docker and Compose. Also Node 24 and pnpm on the Mac: the installer builds the one file the image copies, and installs this checkout's packages first when they are missing or older than the lockfile.

```sh
git clone https://github.com/mgwedd/eido ~/src/eido
cd ~/src/eido
corepack enable
cd packages/relay
deploy/macos/install.sh --instance things --public-port 27481 --agent-port 23917 \
  --service-name Things --consent-purpose "read and change your Things to-dos" --scope things \
  --agent-token-hash <sha256 from the agent>
```

The first install of a relay needs its name, its two local ports and the agent token's hash. It:

1. starts a Colima VM for this relay only (profile `<name>-relay`: 1 CPU, 512 MiB, 10 GiB disk, `--mount none`) and a LaunchAgent, `com.mac-mcp-relay.<name>.colima`, that checks it every 60 seconds, starts it when stopped, and restarts the container (then the VM) when the relay has not answered for about 3 minutes;
2. builds the relay from this checkout (if that fails, nothing that runs is touched), builds the image and stores the agent token's hash on the relay's credentials volume;
3. asks for this relay's owner passphrase, if it has none, and stores only its scrypt hash;
4. starts the container, checks both ports, and then asks, defaulting to no, whether to turn on Funnel and whether to keep the Mac awake on power.

Settings are kept in `deploy/macos/instances/<name>/` (owner-only, not in git), so running `deploy/macos/install.sh --instance <name>` again brings that relay up to this checkout's code with the settings it had; any option you give replaces the stored one. The image is built again only if the bundle, the Dockerfile or the compose file changed, and the container is restarted only if one of those, a setting or a credential did.

Run it from your own checkout. The LaunchAgent runs the watchdog from that folder and the settings live in it, so keep it where it is. eido's updates in the app leave it alone and never restart the relay: to bring the relay up to date, pull and run `deploy/macos/update.sh` (or `pnpm relay:update` at the top of the checkout). eido says so when the relay it finds was built from another version than its own. The installer refuses to run from the copies eido keeps of its versions (`app/versions/`, `app/current`), which updates replace and remove. `deploy/macos/install.sh --help` lists every option. `DRY_RUN=1` prints instead of changing anything.

If an update does not answer on both ports, the installer starts the version that ran before, with its settings, shows the new one's last log lines and exits with an error. Nothing is lost; run it again once the cause is fixed. Once an update answers, the installer removes this relay's older images, except the one it would go back to.

Each part is named after the relay: VM and compose project `<name>-relay`, volumes `<name>-relay-state` and `<name>-relay-credentials`, network `<name>-relay`, log `~/Library/Logs/mac-mcp-relay-<name>-colima.log`.

### A second relay

Give it another name, its own two local ports and its own Funnel port:

```sh
deploy/macos/install.sh --instance eido --public-port 27491 --agent-port 23927 --funnel-port 10000 \
  --service-name eido --scope eido \
  --consent-purpose "see what eido shows it and propose changes you approve with your passkey" \
  --agent-token-hash <sha256 from eido>
```

The installer refuses a port or Funnel port another relay already has. Its connector address carries the Funnel port: `https://<mac>.<tailnet>.ts.net:10000/mcp`. Each relay refuses a token issued for another relay's address, and changing a relay's scope means reconnecting its connector.

### A gateway for several agents

A gateway is one relay with several agents behind it. Add one upstream per run: its name (a lowercase word; also its scope and tool prefix), what the consent page calls it, and its agent's token hash.

```sh
deploy/macos/install.sh --instance mac --public-port 27481 --agent-port 23917 --service-name "this Mac" \
  --upstream things --upstream-label Things --upstream-purpose "read and change your Things to-dos" \
  --agent-token-hash <sha256 from the Things agent>
deploy/macos/install.sh --instance mac --upstream eido --upstream-label eido \
  --upstream-purpose "see what eido shows it and propose changes you approve with your passkey" \
  --agent-token-hash <sha256 from eido>
```

Every agent dials the same agent port with its own token. Add `--upstream-passphrase` to an upstream's run to choose a second passphrase that the consent page asks for before it grants that upstream. `--remove-upstream NAME` takes one off: the relay restarts without it, every grant drops it (one that covered only it ends), and putting it back later needs a new sign-in. A second passphrase added later applies to new sign-ins only. To turn relays installed earlier into upstreams of a gateway, keeping their sign-ins and tokens, see `docs/moving-over.md` (`--import-from`).

Tell the relay how you start each agent, and a call that finds it away ends with that command instead of leaving you to look it up:

```sh
deploy/macos/install.sh --instance mac --upstream eido --start-command "cd ~/dev/eido && pnpm stack:update"
```

Claude sees the command, and the relay never runs it, so put no secret in it. For a relay with one agent, leave out `--upstream`.

The gateway adds one tool of its own, `relay__status`. Ask Claude whether the relay is up, and it can say which agents are connected, when each was last heard from and what to run for one that is away.

Claude sees one connector. On its sign-in page, tick the upstreams it may use; to change that later, disconnect and connect again.

### Funnel

The installer offers to turn it on. By hand ([CLI reference](https://tailscale.com/docs/reference/tailscale-cli/funnel)):

```sh
tailscale funnel --bg --https=443 27481      # on, survives restarts
tailscale funnel status
tailscale funnel --https=443 off             # off; "tailscale funnel reset" clears every Funnel setting
```

### Look after it

```sh
deploy/macos/relay-status.sh --instance things            # VM, LaunchAgent, container, ports, Funnel
deploy/macos/relay-logs.sh --instance things --follow     # the relay's log
deploy/macos/relay-memory.sh --instance things            # memory now and at peak
deploy/macos/uninstall.sh --instance things               # stop it, and stop it starting at login
deploy/macos/uninstall.sh --instance things --purge       # also delete its VM, volumes, image and settings
```

`--instance` may be left out when only one relay is installed. When a part is down, `relay-status.sh` ends with a `Next:` line, the one command to run or thing to do. Restarts by the watchdog, and why, are in `~/Library/Logs/mac-mcp-relay-<name>-colima.log`. When the watchdog cannot bring the relay back, or finds Tailscale signed out or off or Funnel no longer forwarding to it, it shows one notification on the Mac that says what to do. When Tailscale does not answer, it says that it could not look, which is no sign that Funnel is off. To stop a relay on purpose use `uninstall.sh`: the watchdog starts one stopped any other way again.

On a gateway the status also tells two kinds of trouble with an agent apart from one that is not running. `stuck` means that it is connected but did not answer the relay: restart it. `refused` means that it is running with a token the relay does not know: give the relay that token's hash, with the command on the `Next:` line.

When this Mac has less than 5 GiB of disk space left, the watchdog shows one notification, and the status says so. Free up some space: when the disk is full, the relay can no longer save sign-ins and its VM stops. The watchdog deletes nothing itself.

If the status shows `sign-ins  lost`, the relay's record of who is signed in was damaged and it started with an empty one. Connect Claude again from the connector's settings and type the relay's passphrase; the line goes away once that is done. The damaged file stays on the state volume as `relay-state.damaged-<time>.json`, the newest three at most.

By default a relay answers only Anthropic's published outbound addresses, except the consent pages your browser opens. If Claude can't connect and the log shows `not in MCP_RELAY_ALLOWED_CLIENTS`, re-run the installer with `--no-ip-allowlist`.

An agent that needs the Mac (Things does) answers only while you're logged in and the Mac is awake. On power, `sudo pmset -c sleep 0` stops idle sleep and still lets the screen turn off.

## Option 2: on a Linux host

You need a Linux host with Tailscale up, a DNS name pointing at it, and Caddy.

```sh
git clone https://github.com/mgwedd/eido /opt/eido
cd /opt/eido && corepack enable && pnpm install --frozen-lockfile && pnpm --filter @eido/relay build
sudo install -d -m 0700 /etc/mcp-relay
node packages/relay/dist/mcp-relay.mjs hash-passphrase | sudo tee /etc/mcp-relay/owner-passphrase-hash >/dev/null
echo <sha256 from the agent> | sudo tee /etc/mcp-relay/agent-token-hash >/dev/null
sudo chmod 0600 /etc/mcp-relay/*
```

Install `packages/relay/deploy/Caddyfile` with your hostname, and `packages/relay/deploy/mcp-relay.service` with your hostname and the host's tailnet address (`tailscale ip -4`) in `MCP_RELAY_AGENT_LISTEN`, then `sudo systemctl enable --now mcp-relay`. Point the agent at `http://<tailnet-ip>:8788`, and add a Tailscale ACL so only the Mac can reach that port.

## Settings

The relay reads `MCP_RELAY_*` environment variables (`src/relay/config.ts` lists them all). The same names with `THINGS_RELAY_` in front still work, so a relay set up by things-mcp-server keeps running; setting both names to different values is refused.

| Setting                                       | What it does                                                                                                                                                                                         |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_RELAY_PUBLIC_URL`                        | The https origin Claude reaches. Tokens are bound to `<it>/mcp`.                                                                                                                                     |
| `MCP_RELAY_SERVICE_NAME`                      | What the consent page and errors call the agent. Default `MCP server`.                                                                                                                               |
| `MCP_RELAY_CONSENT_PURPOSE`                   | Finishes "<client> wants to ... through this relay".                                                                                                                                                 |
| `MCP_RELAY_SCOPE`                             | The one OAuth scope a relay with one agent grants. Default `mcp`. Refused on a gateway.                                                                                                              |
| `MCP_RELAY_UPSTREAMS`                         | Makes the relay a gateway: its upstreams' names, comma-separated, at most 8, none of them `relay`. Each needs the credential `agent-token-hash.<name>`, and may have `owner-passphrase-hash.<name>`. |
| `MCP_RELAY_UPSTREAM_<NAME>_LABEL`, `_PURPOSE` | What the consent page calls an upstream, and what a client may do with it. `<NAME>` is the name in capitals, with `_` for `-`.                                                                       |
| `MCP_RELAY_UPSTREAM_<NAME>_START_COMMAND`     | What you run on the Mac to start that upstream's agent. Shown in the error when a call finds it away; never run. Up to 200 letters, digits, spaces and `~ / . _ : = @ , ; & + -`. No secrets.        |
| `MCP_RELAY_START_COMMAND`                     | The same, for a relay with one agent.                                                                                                                                                                |
| `MCP_RELAY_ON_MAC`                            | `1` when the relay runs on the agents' own Mac, so errors can say the Mac is awake. The Mac installer sets it.                                                                                       |
| `MCP_RELAY_REDIRECT_URIS`                     | Which apps may connect (below).                                                                                                                                                                      |
| `MCP_RELAY_ALLOWED_CLIENTS`                   | CIDRs allowed on machine-facing routes. The Mac installer sets Anthropic's.                                                                                                                          |

### Which apps may connect

Any MCP client can register with a relay (dynamic client registration), but only with a redirect URI on `MCP_RELAY_REDIRECT_URIS`, a comma-separated list that defaults to Claude's two callbacks (`https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback`). To let another agent connect, add its OAuth callback (on the Mac, `--redirect-uris`) and restart the relay. Taking a URI off the list cuts off every client that registered it, including its existing tokens.

A client's name is whatever it says it is, so the list is the real control: an app is identified by where its sign-in codes go. Matching is exact, so a client that uses a loopback redirect on a changing port (as Claude Code does) can't be listed yet.

## Connect Claude

Add a custom connector with `https://<relay-host>/mcp` (with `:8443` or `:10000` if the relay uses that Funnel port), enter that relay's passphrase on its page and choose Allow. On a gateway, tick the agents the connector may use first.

Whether Claude re-reads the tool list when a gateway says it changed, or only when it next connects, is up to Claude; the gateway answers every `tools/list` with the tools as they are then.
