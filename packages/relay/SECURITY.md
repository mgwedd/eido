# Security model: mac-mcp-relay

What a relay defends against, what it doesn't, and which design choice handles which threat. The reasoning is in DECISIONS.md (D-015, D-016, D-018, D-019, D-020, D-024, D-025).

## Shape

Claude reaches a public HTTPS relay, on the Mac in a container behind Tailscale Funnel or on a Linux host behind Caddy. The agent (an MCP server on the Mac) dials out to the relay's agent listener, over loopback or Tailscale, and long-polls for work. The agent never accepts a connection. Nothing is shared between relays. A gateway is one relay with several agents behind it, and what its agents share is set out under _A gateway_ below.

| Asset                                    | Where it lives                                                                                 | Who can use it               |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------- |
| Agent token                              | With the agent (the Things agent: Mac Keychain); the relay holds only SHA-256                  | The agent, on the agent link |
| Owner passphrase                         | Your head or password manager; the relay holds only a scrypt hash                              | The consent page             |
| OAuth access tokens                      | Relay memory, as SHA-256; 1 hour                                                               | The connected client         |
| OAuth refresh tokens, registered clients | Relay state file (0600), tokens as SHA-256, client secrets as `sha256:<hex>`; 30 days, rotated | The connected client         |

The agent's own secrets (the Things token, an audit key) never reach the relay.

## What the relay enforces

- Dynamic client registration only for redirect URIs on `MCP_RELAY_REDIRECT_URIS` (default: Claude's two callbacks). A client whose redirect URI is taken off the list is refused at authorization, token exchange, refresh, revocation and `/mcp`, with its existing tokens.
- PKCE (S256), single-use 60-second codes, `iss` in the redirect.
- Tokens bound to this relay's `https://<relay>/mcp` (RFC 8707). A token or authorization request for another resource is refused, so one relay's token never works at another.
- One scope per relay (`MCP_RELAY_SCOPE`); a token without it is refused at `/mcp`. On a gateway, one scope per upstream (below).
- Client secrets stored as digests and checked in constant time.
- Consent requires the owner passphrase. Five wrong attempts lock consent for 15 minutes. The page has no script, cannot be framed and sends no referrer.
- Refresh-token rotation with reuse detection. Presenting an old token revokes the whole grant, as does reusing a code. Two exceptions (D-022), so that a lost response or two refreshes at once do not end the grant. For 60 seconds after a rotation, the previous token gets another pair as long as no refresh token issued in its place has been used. After that, for up to three days, it gets one only if no access token issued in its place has been used either, and the new pair replaces the earlier ones. A stolen just-rotated token works in that time, until the holders' next refreshes show the reuse and revoke both; a client that uses the answer to its refresh leaves the thief only the minute.
- A full client list (20) does not refuse registration: the least recently used client without a grant is evicted, or, if all have one, the least recently used one with its grant.
- A Host header allowlist, SDK rate limits on the OAuth endpoints, and a 1 MB body limit on `/mcp`.
- The agent listener refuses wildcard binds and requires the agent token, compared in constant time.
- No message content is logged. Only events and status codes are: refreshes, revocations with their reason, registrations and evictions, by client id, never a token or secret.
- A sign-in or refresh that cannot be saved is refused and undone; a revocation holds even so. A damaged state file is set aside and the relay starts with no clients and no tokens, so everyone signs in again (D-024).
- The relay refuses to start if a credential file is readable by every user or writable by others, or if the state directory is readable by every user.

## A gateway

What keeps a gateway's upstreams apart:

- **Scopes, enforced on every call.** Each upstream is a scope. The consent page has a box per upstream, and the token gets only the ones ticked. `tools/list` shows only covered upstreams' tools, and `tools/call` for any other name is refused as an unknown tool, in the same words whether or not such an upstream exists, so a Things-only grant cannot see or call eido's tools. The relay's own `relay__status` tool (D-023) reports only covered upstreams: connected or not, when last heard from, how many tools, and the start command from the settings. A token that covers no configured upstream is refused at `/mcp` with 403.
- **Optional second passphrase per upstream** (`owner-passphrase-hash.<name>`). Granting that upstream needs it as well as the main one; a wrong one counts toward the lockout.
- **Separate agent links.** Each upstream has its own token, compared in constant time, and its own queue and pending requests. One agent's answers can never be taken as another's, and one agent being slow or away does not hold up another.
- **Sessions bound to their client.** `/mcp` keeps a session per connection, so it can send list-changed notices; a session id presented with another client's token is refused as not found. At most 50 sessions; idle ones close after 24 hours.
- **Removing an upstream** removes it from every stored grant when the relay restarts, ending grants that covered only it, so putting it back (perhaps for another agent) needs new consent. A per-upstream passphrase added later applies to new consents only.

What they share, and what that means:

- _One process, container and VM._ A bug in the relay that lets one client reach past its scope, or a compromise of the relay, reaches every upstream. The scope checks are small and tested, but they are code, not a VM boundary.
- _One public address, Funnel port and set of registered clients._ Removing a client's redirect URI cuts it off everywhere.
- _One main passphrase and one lockout._ Use upstream passphrases for an agent that should need more than the main one.
- _The takeover reader._ `install.sh --import-from` reads an old relay's volumes with a one-shot container running as root with `DAC_READ_SEARCH` added (older relays wrote them as another user), with no network and the volumes read-only. It is not the relay container, and it runs once.
- _Agent-supplied text._ An upstream's tool descriptions and `instructions` reach the client as written (the instructions at connect, or at the end of a later answer, D-025), so a misbehaving agent could describe its tools misleadingly. The prefix and the "Tools named ..." label say which agent the text came from.

## What it does not protect against

- _A compromised relay._ It sees tool arguments and results in memory, and while the agent is connected it can call any tool the agent allows. It cannot read the agent's own secrets. Keep the agent's policy as narrow as remote use needs, keep the relay patched, and rotate the agent token if you suspect it.
- _A stolen passphrase plus an account on an allowed client._ Whoever has both can connect. Use a long, unique passphrase per relay.
- _Client names._ Registration accepts any name, so the consent page's client name is self-asserted. The redirect URI allowlist is what decides which apps can get a token. Verifiable per-client identity would need Client ID Metadata Documents, which this relay does not support yet.
- _Consent lockout as a nuisance._ The lockout is per relay and global, so someone who registers a client and guesses wrong five times can block new sign-ins for 15 minutes. Existing connections keep working.
- _Approval UI._ The client's connector permission prompts are the only per-call approval, unless the agent adds its own.

## On the Mac (D-016)

- **Separation is by container and VM.** Each relay's container runs inside a Colima VM used only for that relay, started with `--mount none`, so no folder from the Mac is shared in. The relay runs as a non-root user with a read-only root filesystem, every capability dropped, `no-new-privileges`, memory, CPU and process limits, and its own network. It cannot read your files, your Keychain or the agent's data.
- **Only relay state persists**, on two named volumes per relay: clients and refresh-token hashes, and the credential hashes, which the relay mounts read-only.
- **TLS ends on the Mac.** Funnel's servers carry the encrypted stream; `tailscaled` on the Mac decrypts it and hands it to the relay's `127.0.0.1` port. No other company sees plaintext.
- **Forwarded headers.** `tailscaled` sets `X-Forwarded-For` itself, replacing anything the client sent. The container trusts exactly one proxy hop.
- **Client allowlist.** By default only Anthropic's published outbound ranges reach registration, token, revocation, metadata and `/mcp`. `/authorize` and `/consent` stay open, because your browser loads them.
- **Ports are on `127.0.0.1` only**, two per relay, refused by the installer if another relay has them.
- **Settings** in `deploy/macos/instances/<name>/` are owner-only (0700 and 0600) and hold no secret; scripts read single keys from them and never source them.

Beyond the Linux case, it does not protect against:

- _A relay compromise being local._ It lands in a container on the Mac that holds your data. A container or VM escape bug would be one step from there. The Linux relay keeps the public listener off the Mac.
- _Local processes._ A process on the Mac that connects to a relay's `127.0.0.1` port can set its own `X-Forwarded-For` and pass the allowlist. It still needs the passphrase or a token for anything that matters.
- _The allowlist is shared._ Anthropic's ranges carry every Anthropic customer's connector calls, so the allowlist narrows who can try and the passphrase and tokens remain the gate.
- _A public hostname._ The Funnel name is public while Funnel is on, and machine names appear in a public certificate log once Tailscale HTTPS is on.

## Out of scope

- Physical access to an unlocked Mac.
- Tailscale, Funnel, Colima, Docker and the `node:22-alpine` base image (pinned by digest) are trusted.
- The agent's own security. Each agent has its own threat model; the relay only carries its messages.
