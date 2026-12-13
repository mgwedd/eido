# 0020: The Eido Helper runs as its own LaunchAgent

Status: accepted with #1263. Supersedes, for the Eido Helper only, the "only the gate starts it" rule and the parent-watch paragraph of ADR 0006 ("Hash-then-exec and gate death"). The file helper is unchanged.

## Problem

macOS (TCC) credits a Calendar or Reminders grant to the process that runs. Until now the gate spawned `eido-helper` once per request, so macOS saw the Helper as part of the gate's process, `node`. The grant had to be given to `node`, which every Node program on the Mac shares, and a `--authorize` run from a terminal was credited to the terminal app instead of the Helper. On the owner's Mac the connector never reached a working grant for `eido-helper` itself (#1259 is the stopgap for the install script).

## Decision

1. **launchd runs the Helper, as itself.** `pnpm install:eventkit-helper` builds and installs the Helper, then writes and loads the LaunchAgent `com.eido.eventkit-helper` (`~/Library/LaunchAgents`). It runs `eido-helper --eventkit-agent --socket <stack dir>/run/eventkit-helper/helper.sock` with `RunAtLoad`, `KeepAlive` and a 10-second `ThrottleInterval`, so it starts at login and restarts when it stops. The plist builder and every `launchctl` call are pure functions with injected effects (`infra/stack/eventkit-helper-agent.ts`).
2. **The grant is asked for in the same identity.** `pnpm install:eventkit-helper --authorize` loads a one-shot launchd job, `com.eido.eventkit-helper.authorize`, that runs `eido-helper --authorize`. The prompt and the grant belong to `eido-helper`, not to the terminal. The script waits up to five minutes for the Helper's answer in the job's log, prints it, then unloads the job and removes its plist.
3. **The gate connects and never spawns.** The stack sets the gate's `EIDO_EVENTKIT_HELPER_SOCKET` when `EIDO_EVENTKIT_HELPER` is set, and keeps the socket's directory at mode 0700 under the owner-only run directory. The gate refuses a socket, or any directory above it, that is not its own user's or root's or that others can write, at start and before every connect. The Helper has no request mode any more: started with no mode, it answers `invalid_request` and exits.
4. **The pin still holds, now on the running process.** Before every call the gate checks the pinned binary on disk (owner, mode and ancestors, SHA-256, as before). It then asks the agent for `status`, the SHA-256 the Helper computed over its own executable when it started, and sends nothing more unless that equals the pin. An agent still running an old build is refused until it reloads.
5. **The limits are unchanged.** 30 seconds per EventKit call inside the Helper and 35 seconds per call in the Apple read client. At most four calls are open at once per runner, and a fifth is refused (`unavailable`), not queued. Reads go through the gate only, and writes go through the gate under a signed approval, with idempotency keys as before. The socket carries no credential; trust comes from the file system and the Helper's own `getpeereid` check that the peer is its own user.
6. **The two failures read differently.** Nothing answering on the socket (the agent is not loaded, or is restarting) is `session_unavailable`: health shows the connector as unavailable without counting a failure, and `pnpm stack:gate connect apple-eventkit` says to run `pnpm install:eventkit-helper`. A refused grant is `permission_denied`, and `connect` says to run `--authorize` or allow `eido-helper` in System Settings. `pnpm stack:status` reports the agent's launchd state.

## What changes in the launch boundary

- Before: the gate was the only process that started the Helper, each Helper lived for one request, and it exited when the gate died (a kqueue parent watch).
- After: launchd starts one long-lived Helper as the owner, and the gate is its only intended client. The Helper accepts a connection only from its own uid, and the socket sits in a directory only that uid can enter. Any process running as the owner could already read the gate's state and start the Helper itself (`apps/helper/README.md`, identity limits), so this gives it nothing new. Under the plane split the session bridge still serves EventKit, and the gate does not read this setting there.
- A gate crash no longer leaves a Helper behind to clean up; it leaves the agent running, as intended. The agent journals write outcomes by idempotency key in `eido-helper-idempotency` under the user's cache directory, so a write whose answer the gate lost is not run twice.

## Residual risks

- A same-uid process can serve the socket and lie about its build hash. That is the same principal that can already replace the binary; separating it from the gate is host-isolation work (#70).
- The status check and the EventKit request use two connections, so an agent restarted between them is caught on the next call, not this one.
- `pnpm stack:uninstall` does not unload the Helper's agent. The owner boots it out by hand (`apps/helper/README.md`).

## Testing

- Swift: `EventKitAgentTests` cover argument parsing, the owner-only socket, refusing a peer of another uid, and not starting without a build hash, against a fake EventKit store.
- Gate: `helper-agent.test.ts` runs the runner against a fake agent on a temporary Unix socket: a missing socket, `permission_denied`, a timeout, the concurrency cap, and a pinned-hash mismatch. `apple-native.test.ts` runs the release Helper's agent in the macOS CI job (no grant exists there, so reads are `permission_denied`).
- Stack: plist contents, `launchctl` argument lists, the load and authorize flows, and the status line are tested with a fake runner. No test loads a LaunchAgent.
- Owner-side only: loading the real agent, granting access in the macOS prompt, and `pnpm stack:gate connect apple-eventkit` reading calendars on the owner's Mac.
