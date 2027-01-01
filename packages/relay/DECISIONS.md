# Design decisions

ADR-style record of major design choices. Read before refactoring: most "this seems weird, let me clean it up" instincts are answered here.

Newest at the top. Each entry: **context** (what we were facing), **decision** (what we chose), **alternatives considered**, **consequences** (what we accept by choosing this).

D-015, D-016 and D-018 were written in things-mcp-server, before the relay had a repo of its own, and keep their numbers. They use the names of that time: `things-relay`, `THINGS_RELAY_*`, `install-relay.sh`, `com.thingsmcp.colima`. D-019 says what those became, and D-020 lets one relay front several agents. The decisions about Things itself (D-001 to D-014, D-017) stay in things-mcp-server.

---

## D-026 — The relay comes back into eido, and stays a program of its own

**Context.** D-019 gave the relay a repo of its own. It changes together with eido's side of the connection, and two repos meant two lockfiles, two sets of checks, two versions to install and update, and an installer in eido that had to guess which relay it was handed (eido #1499).

**Decision.**

- **The source is `packages/relay` in eido** (`@eido/relay`). It imports no other workspace package and none imports it (`//#check:deps`), and `packages/gate` imports neither express nor the MCP SDK. It runs in its own VM and container, as before.
- **One bundle, built on the host.** `build.ts` bundles the relay and its libraries, from eido's lockfile, into `dist/mcp-relay.mjs`. The installer builds it before it touches anything, and the image copies that one file and installs and compiles nothing. This replaces D-018's build of `src/relay` inside the VM. The same sources and libraries give the same bytes in any checkout, so the image is built and the container restarted only when the bundle, the Dockerfile, the compose file or the settings changed.
- **It runs from the owner's checkout.** The LaunchAgent and the settings point there, so the installer refuses eido's own version copies (`app/versions`, `app/current`), which updates replace and remove.
- **An update in eido's app leaves it alone.** The relay is the way in from outside, so it changes only when the owner runs its command. The installer records the bundle's hash in `host.env` (`BUNDLE`), and eido says when it differs from the one its version ships.
- **Moving over keeps the data.** An install whose LaunchAgent runs from another checkout has its settings read from there and is repointed; the VM, volumes and credentials are used as they are. The other checkout is only read, so running its installer goes back.

**Alternatives.** Installing eido's whole workspace inside the image build: slower, needs the network and the lockfile of unrelated packages, and an unrelated change would rebuild the image. Publishing the relay as a package: a release to make for every fix.

**Consequences.**

- Pro: one checkout, one pull, one version.
- Con: the repo is public, so the relay's code is too. Nothing in it is a secret.
- Con: the Mac needs Node and pnpm to build the file before the installer runs, and whatever updates a running relay has to build it after pulling.
- Con: the relay can lag behind eido until the owner runs the command.

## D-025 — A session gets an agent's instructions even if the agent comes later

**Context.** An agent's `instructions` reach a client once, in the answer to `initialize`. A gateway answered that at once from what it knew, while `tools/list` waits for agents still reconnecting (D-021). So a conversation opened just after a relay restart could have an agent's tools and none of the agent's rules for using them, for as long as its session lasted. An agent that changed its instructions had the same effect.

**Decision.**

- **`initialize` waits too.** For a covered agent that is connected and has not answered the gateway's own `initialize`, or that is away in the first 15 seconds after the relay starts, it waits at most the 5 seconds that `tools/list` waits. After that, an agent that has never connected costs no wait.
- **A session told without them is told so.** In place of the missing instructions it gets one line per agent: call `relay__status` before using that agent's tools.
- **They come later with an answer.** The gateway remembers which instructions each session has been given, by agent. The first answer that session gets from `relay__status`, or from a tool of that agent, ends with any it has not been given as they are now. The tool's own content stays first, for a program that reads only that. An error of the protocol cannot carry them, so they wait for the next answer.

**Alternatives.**

- _End the session (404), so that the client opens a new one and reads them._ The protocol says a client must then start a new session, but the MCP SDK's own TypeScript client (1.32) does not: the call fails with "Session not found", so does every later one, and it keeps the old instructions, until the app around it connects again. A client that does start again still has to put the new instructions in front of a conversation already under way, which nothing requires. A sure cost, for a gain that depends on the client. It would also need the calls under way to finish first and a brake for an agent that flaps.
- _Put them in the tools' descriptions._ They would reach the model before the first call, but a tool would then differ from session to session, and clients may ask the owner to approve a changed tool again.
- _Refuse the first call to such an agent until the instructions are read._ It would fail calls from programs that never read them.

**Consequences.**

- Pro: no session ends, and no call is lost or run twice. An agent that flaps with the same instructions repeats nothing; one that changes them each time costs one paragraph per change.
- Con: a client that ignores the line and starts with a change has made that change before it reads the rules.
- Con: `relay__status` no longer reads only the relay's own state (D-023): it may pass on the instructions of an agent the token covers, never of another.
- Con: in the first 15 seconds after a relay restart, connecting takes up to 5 seconds while an agent is away.

---

## D-024 — A full disk or a damaged state file costs sign-ins at most, never the relay

**Context.** The state file was written with one `writeSync` whose result was ignored. On a nearly full disk that call writes part of the text and reports it only in its result, so a cut file was renamed over the good one, and the relay could not start on it. A save that threw left memory ahead of the file: tokens that no restart would know. The VM's disk is 10 GiB, and every build left the image it replaced behind.

**Decision.**

- **A save writes every byte or changes nothing.** The new text is written and synced to a temporary file before the rename; on any failure that file is removed and the old one stays.
- **What cannot be saved is not handed out.** A registration, code exchange or refresh whose save fails is undone in memory and answered with a server error (500), so the refresh token it came with still works. A code is used up either way.
- **A revocation holds even when it cannot be saved.** Memory is then stricter than the file, on purpose: undoing it would bring back a token that may be stolen. The next save of anything writes it, `/revoke` answers with a server error until it is saved, and the log says that a restart before then would undo it.
- **A damaged file is set aside, not repaired.** If the file is not JSON or has the wrong shape, it is renamed to `relay-state.damaged-<time>.json` (over no earlier one; the newest three stay) and the relay starts empty. Nothing is taken from it, since half a file could keep a grant and lose the record that it was revoked. An empty state knows no client and no token, so all it can cause is a new sign-in, with the passphrase.
- **A newer version's file is not damage.** It is refused, as before, and left alone.
- **The owner is told.** The relay logs `sign-ins lost` at each start until a client has signed in, and `relay-status.sh` shows it, exits 1 and says to connect Claude again.
- **Old images go after a healthy install.** `install.sh` removes images that have no name and carry Compose's labels for this relay's project and service. `mcp-relay:local` and `mcp-relay:previous` have names, so the running version and the one to go back to stay.

**Alternatives.**

- _Refusing to start on a damaged file._ Nothing is lost without a word, but the relay is down until someone finds the file inside a VM, and the way out is the same: delete it and sign in again.
- _Keeping the last good copy as a backup to fall back on._ It would bring back refresh tokens rotated or revoked since.
- _`docker image prune`._ It would remove any unnamed image in the VM, whoever made it.

**Consequences.**

- Pro: a full disk stops new sign-ins and refreshes, and the relay carries on when there is room.
- Con: while the disk is full, Claude loses access when its access token expires, within the hour.
- Con: after damage every client signs in again, even if most of the file was readable.
- Con: Docker's build cache is not touched.

---

## D-023 — When an agent is away, say so soon, and say why

**Context.** D-021 holds every call to an absent agent for 15 seconds, then fails with "eido host is not connected". That is right for a restart or a wake, but an agent that has been down for an hour cost 15 seconds a call, and the owner was left to work out whether the Mac, the relay or the agent was at fault and what to run. After a relay restart with an agent away, its tools were missing from the list and nothing said why. A call to a tool the agent had since turned off read as a generic unknown tool.

**Decision.**

- **A short wait once an agent is really away.** The full 15 seconds stays for a recent drop. After 30 of the relay's own 2-second checks in a row without the agent (about a minute), a call waits 2 seconds. Checks are counted, not clock time: they stop while the Mac sleeps, so a call just after a wake still gets the full wait.
- **The error says what is known.** It gives how long the agent has been away (or that it has not connected since the relay started), that nothing was done, and what to run. Where the relay runs on the agents' own Mac (`MCP_RELAY_ON_MAC`, set by `install.sh`), its answering means the Mac is awake, so it says that the agent is what is down. Elsewhere it does not claim to know.
- **The command is a setting**, `MCP_RELAY_UPSTREAM_<NAME>_START_COMMAND` (`MCP_RELAY_START_COMMAND` with one agent), because nothing about an agent belongs in `src`. The relay shows it and never runs it.
- **`relay__status`, one tool of the gateway's own.** For each upstream the token covers: connected or not, when it was last heard from, how many tools it offers, and the same advice. It is always listed, so a client that sees no tools at all can still find out why. No upstream may be named `relay`.
- **Unknown tools say which kind.** For a connected upstream that does not offer the tool, the gateway asks it for its list again, then says that the agent no longer offers it. If the agent does not answer that, the call goes to it as before. For any other name, the error lists the prefixes the token covers. An upstream outside the token reads exactly like one that does not exist.

**Against D-020.** D-020 has the relay know none of the agents' tools and hold none of its own. `relay__status` keeps the first part: it reads only the relay's own state (names from its settings, connection times, counts), never a tool's name, arguments or results, and it goes through the same scope filter as every other tool, so a token for one upstream does not learn that another exists. It gives up the second part, for the case where the agents cannot answer. A plain relay stays a pipe and gets no tool.

**Alternatives.**

- _Clock time since the agent was last seen._ A Mac that slept for eight hours would get the short wait at the moment it most needs the long one.
- _Failing at once when away._ An agent that is just starting would miss calls it could have answered.
- _MCP `instructions` or a log notification for status._ `instructions` are read once, at connect, and clients need not show notifications.
- _Refusing any tool that is not in the kept list, without asking again._ An agent that adds a tool without a notification would have it refused until the next listing.

**Consequences.**

- Pro: a call to an agent that is down takes 2 seconds and ends with the command that fixes it. This replaces D-021's "takes 15 seconds to fail".
- Con: an agent that comes back between 2 and 15 seconds after a call misses that call; the next one reaches it.
- Con: on a Linux host the relay does not sleep with the Mac, so a call in the first seconds after the Mac wakes gets the short wait.
- Con: the start command is shown to every client whose token covers that upstream. It must hold no secret.

**Amended: the wait holds from the moment an agent leaves.** An agent counts as connected for 10 seconds after a poll ends. A call in those seconds was taken for one that the agent already had, so it waited the full 60 seconds. Now every call has the wait above until a poll takes it, also when the poll that took it turns out to have been cut off. It starts again when the agent delivers something. The 60 seconds are for a call the agent has.

**Amended: what a Bad Gateway means is said in advance.** When the Mac is asleep or offline, or the relay's container is down, nothing here can answer, and Claude sees a bare 502 from Tailscale or its own connector. A gateway's `initialize` now starts its instructions with what that means, whether to retry, and what the owner can run. It says which calls did nothing (those started while the relay was away) and which may have run (those already under way), because Claude cannot tell the two failures apart. The status itself still does not belong in instructions, as above; this text is fixed, the same for every token, and names no upstream. A second listener on the Mac that answers when the relay does not was left out: it would be one more thing on the public port, and it could not answer in the commonest case, a Mac that is asleep.

---

## D-022 — A grace window on refresh rotation, eviction for a full client list, restarts only on change

**Context.** Rotating a refresh token and revoking the family on any reuse also revokes it when nothing is wrong: the response to a refresh is lost and Claude retries, or two refreshes of one token run at once. Either killed the connector until the owner signed in again. Claude also registers a new client for each fresh connection, so 20 connections filled the client list, after which registration was refused. And every `update.sh` recreated the container, dropping every access token and `/mcp` session even when nothing had changed.

**Decision.**

- **Grace window.** For 60 seconds after a refresh rotates a token, that token gets another new pair, as long as no token issued in its place has been used. The relay keeps only digests, so it cannot hand back the pair it already sent; it issues a sibling and records it. All siblings work, since the relay cannot know which answer the client kept. Using one retires the others. Outside the window, after a successor has been used, or for a retired sibling, presenting an old token revokes the family as before. The client id, scope and resource checks apply to a repeat too.
- **Eviction instead of refusal.** A registration that would pass the cap evicts the least recently used client with no live grant; if every client has one, the least recently used of all, and its grant. "Used" is registration, authorization, a code or refresh exchange, or an access token (the last is saved with the next state change).
- **Recreate on change.** `install.sh` stores a digest of the image ID, the relay's settings and its credential files in `host.env` once the relay answers, and passes `--force-recreate` only when the digest differs or it took over another relay's state.
- **Event lines.** Refresh success and failure, revocation with its reason, registration and eviction are one line each on stderr, with an ISO time and the client id, never a token, secret or passphrase.

**Alternatives.**

- _Return the same pair again._ Needs the raw successor kept, against "never store a credential in the clear".
- _Replace the unused successor on a retry._ One live token at a time, but in the concurrent case the client may keep the replaced one and lose its grant an hour later.
- _A longer window, or none with a longer-lived refresh token._ A minute covers retries and races; anything longer only helps a thief. (Amended below: longer, but only while nothing shows that the answer arrived.)
- _A higher client cap._ Delays the same refusal.

**Consequences.**

- Con: someone holding a just-rotated token can get a working pair within the minute. It is a second lineage only until either side refreshes: the other side's next refresh then presents a retired token and revokes both. Until then a theft goes unnoticed, at most until the legitimate client's next refresh.
- Con: with every client holding a grant, a registration signs one out. Registration stays limited to the redirect allowlist, the client address allowlist and the SDK's rate limit; a flood evicts at most one grant-holder, then churns its own idle entries.

**Amended: a refresh whose answer never arrived can be asked for again for three days.** The relay runs on a Mac that sleeps. If it slept between rotating a token and Claude getting the answer, Claude came back hours later with the only token it had, was taken for a thief, and the owner had to connect again. The minute could not tell a lost answer from a stolen token. What can is whether anything issued in the old token's place has been used.

- _The first 60 seconds are as before_: two refreshes at once may both be real, and one of them may use its access token before the other arrives.
- _After that, the old token gets a new pair only if nothing issued in its place has been used_, neither a refresh token nor an access token. The first request with such an access token ends it, and that is saved at once, so a restart does not reopen it. A client that gets an answer normally uses it within seconds.
- _The new pair replaces the ones before it._ Their access tokens stop working and their refresh tokens count as reuse. So if the client did have the answer and someone else sent the old token, the client's next refresh revokes the grant. The new answer has 60 seconds of its own for a repeat.
- _Three days from the first rotation is the cap_, and a repeat does not extend it (a last repeat has its 60 seconds). That covers a Mac that sleeps from Friday evening to Monday. The old token's own expiry holds too.
- _Revoking works with that token as well_, since it is the only one such a client has.
- _The state file_ has one more optional field, `unansweredUntil`, a time. A token rotated by an older relay has none and gets only the minute, because that relay did not note whether the answer was used. An older relay ignores the field, so going back works.

What it gives a thief: someone who has the old token, but not the answer, can use it for up to three days instead of a minute, and only if the client has not used the answer. If the client lost it, the old token is still that client's current one, no more exposed than the 30-day token of a client that has not refreshed yet. If the client has it and sits idle, that time is new. Either way both cannot carry on: the next refresh by the one left behind revokes the grant. OAuth 2.1 and RFC 9700 ask for reuse of a replaced token to be detected, and for the grant to be revoked then; that still holds for every token whose replacement was seen in use.

Alternatives: _a longer fixed window_, which would also be open after the answer was used. _No cap_: safe by the same argument, but a replaced token should not stay good for a month. _Counting only the relay's waking time_, as D-023 does: a shorter cap would do, but the count would have to be saved every few seconds, and Claude may not be used until long after the Mac wakes. _Watching whether the answer was sent_: it goes to `tailscaled` on the same Mac, which takes it whether or not Claude ever gets it.

Consequences: a client that sleeps on a lost answer for longer than three days still has to connect again. The cap is by the clock, so a clock set back leaves it open for longer, as it does every expiry here. If the disk is full when an answer is first used, that is only in memory until the next save, as in D-024.

---

## D-021 — Calls and tool lists ride out restarts and sleep

**Context.** An agent such as Claude Duet calls a gateway's tools unattended over long sessions. The relay restarts on every update and the Mac sleeps. Calls made in that window failed at once, tools disappeared from the list 10 seconds after an agent dropped, a timed-out call read as not done although it might still run, and request ids started again at `r1`, so a late answer from before a restart could match a new request.

**Decision.**

- A request for an absent agent is held up to 15 seconds for it to poll (inside the 60-second limit), and the reference client's retry backoff is capped at 5 seconds.
- A timeout says whether the request was never picked up (nothing was done) or was delivered (it may still have happened; check before retrying).
- Request ids carry a random per-process prefix.
- A `tools/call` the relay cannot get answered returns a result with `isError: true`, not a JSON-RPC error, so Claude shows a failed tool and not a broken connector.
- A gateway keeps each upstream's last tool list in memory while it is away, and `tools/list` waits at most 5 seconds for any upstream. This supersedes D-020's "forgets its tools when it stops polling".
- Gateway sessions are closed after 24 idle hours, not one (D-020).
- `notifications/cancelled` is passed on under the relay's id, and only for a request of the same session (on a plain relay, the same OAuth client) whose id is unambiguous.

**Alternatives.** Persisting tool lists across a relay restart: not done, to keep tool descriptions out of the state volume; instead `tools/list` waits briefly for agents just after a start. Holding calls until the 60-second limit: a caller would wait a minute to learn the Mac is asleep.

**Consequences.**

- Pro: a relay update or a short wake-up gap is invisible to most calls.
- Con: a listed tool may belong to an agent that is away; the call says so.
- Con: a call to an agent that is really gone takes 15 seconds to fail.
- Con: after a relay restart, until agents connect, the list is still partial for an agent slower than 5 seconds; the client hears `list_changed` when it arrives, if its session survived.

---

## D-020 — A gateway: one relay in front of several agents, with a scope per agent

**Context.** D-019 gave each agent its own relay and rejected one relay for every agent. With Things and eido both running, the owner asked for the relay to be a gateway instead: Claude should see one connector, the agents should publish their own tools rather than the relay knowing them, and an agent should be able to add or remove tools while running. A relay per agent also costs a VM each and one of Funnel's three ports each.

**Decision.**

- **Gateway mode** when `MCP_RELAY_UPSTREAMS` names upstreams. Without it a relay is the D-019 pipe, unchanged.
- **The relay answers MCP itself.** It answers `initialize` (with `tools.listChanged`) and `ping`, lists each upstream's tools and offers them as `<upstream>__<tool>`, and routes `tools/call` by the prefix. Everything else gets "method not found". The agents keep their own tools and policy; the relay knows none of them.
- **Tools are found live.** The relay initializes and lists an upstream when it starts polling, lists it again when it sends `notifications/tools/list_changed` and on every client `tools/list`, and forgets its tools when it stops polling. Each change goes to connected clients as `notifications/tools/list_changed`, so `/mcp` keeps a session per connection for that stream, bound to the client that opened it.
- **A scope per upstream, enforced on every call.** The upstream's name is its scope. The consent page has a box per upstream, the token carries the ones ticked, and list and call filter by them. An upstream can require a second passphrase. Removing an upstream ends grants that covered only it.
- **Separate agent links.** Each upstream has its own token hash (`agent-token-hash.<name>`, all distinct), queue and pending requests.
- **Old grants keep working.** A grant from a one-agent relay at the same address, with that agent's name as its scope, refreshes as a grant for that upstream, so the Things relay becomes a gateway without Claude signing in again.
- **On the Mac,** `install.sh --upstream` adds upstreams one per run, and `--import-from` takes over a relay installed earlier (its sign-ins, passphrase and agent token) and stops it, leaving its VM and volumes for a rollback.

**What this does about D-019's objections.** "A bug in routing would open one app's tools to another's grant": the scope filter is on the list and the call, a token that covers no upstream is refused before any routing, and tests check that a grant for one upstream neither sees nor calls another's tools. "One passphrase for everything": an upstream can have its own. "One client list and one process": still true, and accepted.

**Alternatives.**

- _Keep a relay per agent_ (D-019). Strongest separation, but several connectors, a VM each, and no way past three public agents. Still supported, for an agent that needs it.
- _Route by path_ (`/things/mcp`, `/eido/mcp`), one resource each. Keeps tokens apart by audience, but Claude would still need a connector per agent, which is what the owner wanted to avoid.
- _Pass every client message through and rewrite names on the way._ Less code in the relay, but every client's `initialize` would reach every agent, and the relay could not answer while an agent is away. Rejected.

**Consequences.**

- Pro: one connector, one VM and one Funnel port for every agent; an agent can change its tools without a restart.
- Pro: a gateway grant can still be narrowed to one agent, by ticking only it.
- Con: the upstreams share a process, VM, public address, registered clients, main passphrase and lockout. A relay compromise reaches all of them (SECURITY.md, _A gateway_).
- Con: `/mcp` is stateful on a gateway (at most 50 sessions; idle ones close after an hour). A client that loses its session starts a new one.
- Con: tool names grow a prefix, so a client's saved permissions for the old names (`list_todos`) apply to `things__list_todos` afresh.
- Whether a client reloads its tools on `list_changed` or only when it reconnects is up to the client.

---

## D-019 — The relay gets its own repo, made generic, one instance per agent

**Context.** The relay was built for Things, but nothing in it reads Things: it forwards MCP messages without looking at them. The owner wanted a second agent, eido, behind the same kind of relay, and asked whether the relay could serve both securely. eido's first setup copied the Mac files and built the relay from a things-mcp-server checkout, which tied eido's deploy to another app's repo. The relay also needed better OAuth before more than one app used it.

**Decision.**

- **Its own private repo, `mac-mcp-relay`**, with the relay's history brought over by `git filter-repo` (the relay code, its tests, the deploy files and these documents), so `git log` and `git blame` still explain each line.
- **Generic names.** Settings are `MCP_RELAY_*`; `THINGS_RELAY_*` is still read, so a relay set up from things-mcp-server keeps running, and setting both to different values is refused. The CLI is `mcp-relay`, the image `mcp-relay:local`, container paths `/var/lib/mcp-relay`. Defaults say "MCP server" and scope `mcp`; each relay sets its own service name, consent purpose and scope.
- **One relay per agent, as a named instance on the Mac.** `deploy/macos/install.sh --instance NAME` gives each its own Colima profile and compose project (`NAME-relay`), volumes, network, ports, Funnel port, passphrase, agent token, OAuth clients and watchdog LaunchAgent (`com.mac-mcp-relay.NAME.colima`). The names match what the old installers made (`things-relay`, `eido-relay`), so moving over keeps every registered client, refresh token and credential hash. Settings live in `deploy/macos/instances/NAME/`, owner-only and out of git.
- **OAuth hardened first** (things-mcp-server #21): tokens and authorization requests for another resource are refused, each relay grants one configurable scope, client secrets are stored as digests and compared in constant time, and a client whose redirect URI leaves the allowlist is cut off with its tokens.
- **Allowlist, not freeze.** The owner wants other agents to connect too, so dynamic registration stays open to redirect URIs on the list rather than being frozen after Claude registers.

**Alternatives.**

- _One relay for every agent, routed by path or scope._ Fewer VMs, but one passphrase, one client list and one process for everything; a bug in routing would open one app's tools to another's grant. Rejected.
- _A setting in things-mcp-server to tell agents apart._ Keeps a generic service inside an app repo and every other agent tied to it. Rejected.
- _Client ID Metadata Documents_ would give verifiable client identity, but Claude's support and the SDK's are not there yet; the redirect allowlist is the control until then.

**Consequences.**

- Pro: an agent's repo carries only its agent. eido's installer calls this repo's with eido's settings.
- Pro: a grant for one relay never opens another, by resource, scope, credentials and VM.
- Con: each relay is its own VM, about 512 MiB reserved. Funnel's three ports cap a Mac at three public relays.
- Con: client secrets are digested when the state file loads, so code from before #21 cannot check them. Back up the state volume before moving over, so a rollback can restore it.
- things-mcp-server no longer has the relay code (its D-023); its Things agent (`relay-transport.ts`, the `com.thingsmcp.relay` LaunchAgent) stays there and dials this relay unchanged.

---

## D-018 — The relay's VM is supervised by a watchdog, and its build compiles the relay alone

**Context.** The relay's Colima VM stopped about 40 minutes after install and nothing started it again. The LaunchAgent ran `colima start` in the foreground with KeepAlive on failure, but the installer had already started the VM, so the agent's start returned at once with success and launchd never ran it again. Separately, the image build compiled the whole project, which peaks near 260 MiB in tsc, inside a 512 MiB VM that also runs Docker.

**Decision.**

- Replace the start-once agent with a watchdog: a LaunchAgent that runs `relay-watchdog.sh` at load and every 60 seconds. It does nothing while the VM runs; when it is stopped, it logs the time and the tail of Lima's host log and the VM's serial console (where an out-of-memory kill or kernel panic shows), then starts it.
- `relay-status.sh` shows each part's state; `relay-memory.sh` shows the VM's and the container's memory now and at peak, and with `--build` measures a rebuild.
- The image compiles only `src/relay` (`tsconfig.relay.json`), which peaks near 160 MiB.

**Alternatives.** KeepAlive on the foreground colima process: colima's foreground mode exits when the VM is already up, so the agent would loop or give up. Raising the VM's memory: possible, but measure first; the owner wants a small footprint.

**Consequences.** A stopped VM is back within about a minute, with a log line saying why it stopped. The watchdog does not restart the VM on purpose stops by the uninstaller, which boots it out first.

**Amended: the watchdog also sees that the relay answers, and an update that does not come up is undone.** A running VM is not a working relay. With Docker, the port forward or the container stuck, the watchdog saw nothing wrong and Claude was cut off until someone looked. And an update replaced a relay that worked with one that did not, with no way back.

- _The check._ After the VM check, the watchdog asks the agent port on `127.0.0.1` with no token and expects 401, which shows that every part up to the relay works. It needs no credential and no new endpoint. The agent listener notes requests with no token at most once an hour, so the check does not push the lines `relay-status.sh` reads out of the container's 3 MB log; a wrong token is still noted every time.
- _Acting._ After three failed checks in a row it logs the relay's last lines and restarts the container, then the VM if that did not help. At most once in 15 minutes, so a relay that cannot start is not restarted in a loop. Checks more than three minutes apart (the Mac slept) do not add up. Every colima and docker call has a time limit, since a stuck VM makes them hang.
- _During an install._ `install.sh` leaves its process ID in `instances/<name>/installing` while the relay may be down on purpose, and the watchdog does nothing meanwhile. The file stops counting when that process ends, or after an hour.
- _Going back._ Before it builds, `install.sh` tags the image the container is running `mcp-relay:previous`. If the new container does not answer, it shows that container's last log lines, puts the old image and settings back, starts it, and exits 1 saying that it kept the old version. It takes the running container's image rather than the last one built, which may never have started.
- _Not undone._ The credential files and the state volume stay as the new version left them. So a relay version that changes the state file's format must keep the old one readable, or going back signs every client out. After `--remove-upstream` the new settings stay too, because the old ones name an upstream whose token hash is gone. `compose.yaml` is the new checkout's.
- _A container stopped by hand_ is started again. Use `uninstall.sh` to stop a relay on purpose.

**Amended: the watchdog sees the port Funnel uses, gets past a start that does nothing, and tells the owner on the Mac.** Four ways a Bad Gateway could last with the watchdog running:

- _The public port._ It asked only the agents' port. Each port has a forward of its own, so the one Funnel uses could be dead while every check passed. It now asks both. On the public port it asks for `/consent` by address, which the relay refuses before anything else and without a log line.
- _A start that hangs_ had no time limit, and launchd runs no second copy, so nothing tried again. The limit is 10 minutes.
- _A start that fails or does nothing_ was repeated every minute for ever. A power cut can leave parts of a VM that block a start, and when colima cannot look into a VM that runs it calls it stopped, after which `colima start` says "already running" and exits 0. A start now counts only once the relay answers. After two that did not help, the watchdog runs `colima stop --force` before the next, and from then on tries once in 15 minutes. A relay that answers is left alone whatever colima says of its VM.
- _Nobody was told._ When its own repair did not help, it shows one macOS notification with the command to run, once until the relay answers.

While the relay answers, it also looks every five minutes at Tailscale (signed out, off, not running) and at Funnel, and shows one notification after two bad looks in a row. It reports a Funnel only if it has seen it on. It never turns either on, because they decide whether this Mac can be reached from the internet, and turning them off may be deliberate. Notifications hold the relay's name and a command, and stay on this Mac. Being offline is not reported: it is normal when travelling, and Tailscale reconnects by itself.

**Amended: the watchdog claims only what it saw, and warns before the disk is full.**

- _A look that fails_ at Tailscale or Funnel (no answer in time, an answer that does not say, no room to keep it) is reported as unknown, never as a fault, and nothing is repaired on it. `tailscale status` failing at once is not such a look: it means Tailscale is not running.
- _A disk nearly full._ Below 5 GiB free the watchdog warns once, and not again until there have been 6 GiB. It deletes nothing: superseded images go at install (D-024), and space freed inside the VM may not return to the Mac.
- _A restart it cannot record_ would repeat every minute, so it restarts no container or VM that answers wrongly, and forces no stop, without first saving that it did. A VM that is simply stopped is still started.

---

## D-016 — Mac-only remote access: the relay in a hardened container on the Mac, behind Tailscale Funnel

**Context.** The owner wants Claude to reach Things with only the Mac, no Linux host, and wants it to need little upkeep: minimal overhead, one install step, always on. D-015 put the relay on Linux and rejected Funnel on the Mac because it would put an internet listener and the OAuth code on the machine that holds the Things token, the audit key and an unlocked user session. That rejection was about running all of it in one process as the owner. It does not rule out running the same relay on the Mac with a real boundary around it.

**Decision.** Keep D-015's split, and let both halves run on the Mac:

- **The relay runs in a container** (`deploy/macos/Dockerfile`, `compose.yaml`). On macOS every container runs inside a small Linux VM, so the relay is separated from the owner's account by a hypervisor as well as by the container. The container runs as a non-root user with a read-only root filesystem, every capability dropped, `no-new-privileges`, a memory, CPU and process cap, no folder from the Mac mounted, and its own bridge network. The image has node and the relay's runtime dependencies only (npm and yarn removed), is built from the checkout with no install scripts, and starts from a digest-pinned `node:22-alpine`.
- **Only relay state is persistent**, on two named volumes: registered clients and refresh-token hashes (read-write), and the two credential hashes (read-only to the relay, written by one-shot containers with no network).
- **Ports are published on the Mac's `127.0.0.1` only**: 27481 for Funnel, 23917 for the agent link. Inside the container the relay binds its own `eth0` address (new `@eth0:8787` listen syntax), because loopback inside a container cannot be published and binding every interface is still refused.
- **`things-mcp` stays a LaunchAgent in the owner's session** and dials `127.0.0.1:23917` with the same Keychain-held bearer token. It still opens no listener.
- **Public HTTPS comes from Tailscale Funnel**, proxying `https://<mac>.<tailnet>.ts.net` to `127.0.0.1:27481`. TLS ends in `tailscaled` on the Mac; Funnel's relay servers pass the encrypted stream through. `tailscaled` keeps the public `Host` and sets `X-Forwarded-For` to the client address, overwriting any value the client sent.
- **The relay trusts exactly one proxy hop in the container** (`THINGS_RELAY_TRUST_PROXY=1`), because `tailscaled`'s connection reaches it through the runtime's port forward rather than from loopback. Trusting every hop (`true`) is refused in code.
- **An optional client allowlist** (`THINGS_RELAY_ALLOWED_CLIENTS`). The installer sets it to Anthropic's published outbound ranges (`160.79.104.0/21`, `153.61.208.0/20`), so registration, token, revocation, metadata and `/mcp` answer only Claude's servers. `/authorize` and `/consent` stay open, because the owner's browser loads them from wherever the owner is.
- **The relay refuses credential files that every user can read or anyone else can write, and a state directory that every user can read.** This applies on Linux too.
- **One installer, `deploy/macos/install-relay.sh`**, offers to install Colima, Docker and Compose with Homebrew, starts the relay's own Colima VM and a LaunchAgent that starts it at login, builds the image, sets up the token and passphrase, starts the container (`restart: unless-stopped`), installs the `things-mcp` LaunchAgent, checks both ports, and then asks, defaulting to no, before turning on Funnel and before setting the Mac not to sleep on power.

**Runtime.** The owner chose **Colima**: open source (MIT), installed with Homebrew, and scriptable end to end, so the installer can set it up with no app settings to click. The relay gets its own Colima profile, `things-relay`, so it does not depend on or disturb Colima's default VM:

- _Small._ 1 CPU, 512 MiB of memory and 10 GiB of disk, against Colima's defaults of 2, 2 and 100. The relay uses about 30 MB; the rest is the VM's own Linux and Docker.
- _Nothing shared in._ Colima mounts the owner's home folder into its VM, writable, by default. The installer starts the profile with `--mount none`, so a container escape into the VM finds no host files.
- _Apple's virtualization_ (`--vm-type vz`) on Apple silicon with macOS 13 or later; Colima's default elsewhere.
- _Docker context untouched_ (`--activate=false`); the scripts talk to the profile's own socket.
- _Start at login_ from a LaunchAgent (`com.thingsmcp.colima`) that runs `colima start things-relay --foreground`. `brew services start colima` would only start the default profile.

_OrbStack_ has a lower idle cost and starts at login from a setting, but is closed source and configured by hand; the compose file still works with it, run by hand. _Docker Desktop_ is heavier, installs a privileged helper and needs a paid licence for larger businesses. _Apple's `container` tool_ needs macOS 26 and Apple silicon and does not yet document restart policies, start at login or compose.

**Alternatives.**

- _The relay as a hidden macOS user (`_thingsrelay`) under launchd._ The first version of this decision. Lighter (no VM), but the boundary is a Unix user on the owner's own kernel, there is no sandbox beyond it, and setting it up needs `sudo` for `dscl`, a root-owned code folder and a LaunchDaemon. Replaced: the container gives a stronger boundary with no `sudo` at install.
- _Cloudflare Tunnel._ Truly outbound-only and well hardened, but TLS ends at Cloudflare's edge, so Cloudflare sees bearer tokens, the passphrase on the consent page and every Things title and note that passes through. It also needs a domain on Cloudflare, or a quick tunnel whose URL changes on every start and so cannot be an OAuth issuer. Rejected for privacy.
- _ngrok and similar hosted tunnels._ Same plaintext problem as Cloudflare.
- _The relay in the `things-mcp` process, or as the owner's user._ One process to compromise for everything: the Things token, the audit key and the Keychain. Rejected.
- _Keep the Linux relay (D-015)._ Still supported and still the stronger isolation. This decision adds an option; it does not replace D-015.

**Consequences.**

- Pro: one machine, nothing to rent, no `sudo` to install. The Mac opens no port on the LAN or router; Funnel traffic arrives over Tailscale's existing outbound connection.
- Pro: no third party sees plaintext. TLS ends on the Mac.
- Pro: a relay compromise lands in an unprivileged, read-only container inside a VM, with no view of the owner's files or Keychain.
- Con: the Colima VM reserves 512 MiB of memory and costs a little battery. The relay itself uses about 30 MB.
- Con: the IP allowlist rests on Anthropic's published ranges. If they change, Claude's calls get 403 until the list is updated; the relay logs every refusal with the address. The ranges are shared by every Anthropic customer, so the allowlist narrows who can try, and the passphrase and tokens remain the real gate.
- Con: with one trusted hop, a process on the Mac that connects to `127.0.0.1:27481` directly can choose its own `X-Forwarded-For`. Local processes are already inside the boundary that matters (they run beside the Keychain), so this is accepted.
- Con: the Funnel hostname is public and lasts as long as the machine's name.
- Con: Things answers only while the Mac is awake and logged in. When it sleeps, Claude gets a connection error.
- CLAUDE.md rule 7 is reworded: the rule is now "no listener in `things-mcp`", not "no listener on the Mac", and it names the only allowed shape for a relay on the Mac.

---

## D-015 — Remote access through a Linux relay the Mac dials out to

**Context.** The owner wants Claude (claude.ai, the phone app, Claude Duet) to reach Things as a custom connector. A custom connector needs a public HTTPS URL and an OAuth sign-in Claude accepts (dynamic client registration, PKCE, refresh). Things itself can only be driven from a Mac (D-008, D-014), and the owner wants the internet-facing part on Linux with the Mac opening no inbound port. Task #17 planned "HTTP transport + bearer auth" on the Mac behind Tailscale; that alone can't serve Claude's connector, which lives outside the tailnet and only speaks OAuth.

**Decision.** Split the server:

- **Linux relay (`src/relay/`, `things-relay`).** Public HTTPS (Caddy in front, relay on loopback). It is an OAuth 2.1 authorization server built on the MCP SDK's router: registration only for allowlisted redirect URIs (Claude's callback), owner passphrase on the consent page (scrypt, lockout), opaque tokens stored as SHA-256, 1-hour access tokens in memory, 30-day rotating refresh tokens with reuse detection, every token bound to the relay's `/mcp` resource. `/mcp` is stateless Streamable HTTP. The relay holds no Things credential, runs no tool and writes no audit row.
- **Mac (`RelayClientTransport`).** `things-mcp` with `THINGS_MCP_RELAY_URL` set dials out to the relay's agent listener, which binds to the relay's tailnet address only, and long-polls for MCP messages. It authenticates with a 256-bit agent token from Keychain (`relay-agent-token`); the relay keeps only its SHA-256. The same `Server`, `executeTool()`, policy, Things token and encrypted audit log serve both stdio and relay mode.

**Alternatives.**

- _HTTP transport on the Mac plus Tailscale Funnel._ Simplest, but puts an internet listener and the OAuth code on the machine that holds the Things token, the audit key and an unlocked user session, and Funnel is a public ingress into the Mac.
- _HTTP transport on the Mac, tailnet only, bearer token (the original #17)._ Good for a client on the tailnet, but Claude's connector is not on it.
- _A hosted relay or a third-party tunnel._ Puts tool traffic through someone else's server.
- _Things Cloud API on Linux._ Rejected in D-014.

**Consequences.**

- Pro: the Mac opens no port, needs no Funnel, and keeps every secret it had. A compromised relay can call the tools the Mac's policy allows while it holds the agent link, but cannot read the Things token, the audit key or the Keychain.
- Pro: CLAUDE.md rule 7 holds and is stronger: the public HTTP surface requires an OAuth bearer bound to the resource, and the agent link requires its own Keychain-held bearer even on the tailnet.
- Con: the relay sees tool arguments and results in plaintext in memory while forwarding them. It never logs or stores them, but it is one more host to patch and trust.
- Con: one more moving part. When the Mac is offline, tool calls fail fast with "Things host is not connected".
- Con: the relay is Linux and Node, outside the "Apple-only" convention. Only `src/relay/` is cross-platform; it imports no Things, AppleScript, Keychain or audit code.
- Con: refresh tokens and registered clients persist in a 0600 JSON file under the relay's state directory. Deleting it revokes everything.
- Policy is unchanged: remote callers get exactly the tools `policy.yaml` allows. A stricter remote policy is a follow-up if wanted.

---

## Adding a decision

When making a non-trivial design call, add a new entry at the TOP (newest first). Template:

```md

```
