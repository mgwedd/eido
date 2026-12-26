# Eido Helper

The macOS 14+ native adapter for Apple Calendar and Reminders, tracked by #749
(part of #79). It uses EventKit and contains no network client, credentials,
delete operation, or package dependencies. It also runs Apple's on-device
language model for core, with no network and no Private Cloud Compute (see
[On-device model](#on-device-model)). The gate never starts it (#1263,
[ADR 0020](../../docs/adr/0020-helper-launchagent.md)): on the login stack it runs as
its own LaunchAgent, `com.eido.eventkit-helper` (`eido-helper --eventkit-agent`), and
serves the EventKit operations and its build hash on a Unix socket to its own user
only. The gate checks each request and response against the shared schemas. Read
operations reach it through the gate's read client; writes run only after the gate
verifies signed approval. In [session bridge mode](#session-bridge-mode) (#825), under
the plane split, the same executable runs as an agent in the owner's login session
and serves a wider fixed table of operations to the gate's OS user only.

## Build and permission setup

From the repository root:

```sh
swift build --package-path apps/helper -c release
swift test --package-path apps/helper
```

For the dev stack, `pnpm install:eventkit-helper` does the build, the install below, the hash and the
LaunchAgent in one step ([`scripts/install-eventkit-helper.ts`](../../scripts/install-eventkit-helper.ts)). It
writes `~/Library/LaunchAgents/com.eido.eventkit-helper.plist` and (re)loads it, so launchd runs
`eido-helper --eventkit-agent --socket <stack dir>/run/eventkit-helper/helper.sock` now and at every
login, restarting it ten seconds after it exits; it makes that socket's directory with mode `0700`.
It then writes the two settings to `stack.env`, starts the running parts of eido again so the gate reads
them, and has macOS ask for Calendars and Reminders. Where no `stack.env` takes them (none is set up, or
the plane split runs the gate) it prints the two lines instead. It records the hash of the sources it
built beside the binary (`eido-helper.source`), which is how `pnpm stack:doctor` tells that a Helper is
older than eido. What is left is `pnpm stack:gate connect apple-eventkit`, or Connect in the app. It takes another absolute install directory as its
one argument. Run it again after a Helper change: it reloads the agent from the new bytes.
`pnpm stack:status` shows whether the agent is loaded. The agent logs to
`~/Library/Logs/eido-dev/eventkit-helper.{out,err}.log`; a start it refuses is named there by its code.

The executable is `apps/helper/.build/release/eido-helper`. Its executable Mach-O
contains an embedded Info.plist with the EventKit full-access privacy descriptions.
Install it as the gate's OS user into a directory that user owns, with directory
mode `0700` and executable mode `0500`. For a gate running as the current user:

```sh
install -d -m 0700 "$HOME/Library/Application Support/eido-dev/helper"
install -m 0500 apps/helper/.build/release/eido-helper "$HOME/Library/Application Support/eido-dev/helper/eido-helper"
```

Configure **the gate's** launch environment with `EIDO_EVENTKIT_HELPER` set to
that installed binary's absolute path and `EIDO_EVENTKIT_HELPER_SHA256` set to its
lowercase SHA-256. The two are set together; the gate will not start with only one.

```sh
shasum -a 256 "$HOME/Library/Application Support/eido-dev/helper/eido-helper"
```

Before every launch the gate hashes the resolved binary and refuses to run it when
the hash differs from the pin, so a rebuilt or replaced Helper needs a new pin.
The gate refuses a relative path, symlink,
non-regular file, executable owned by another user, or group/world-writable file.
Its containing directories must be owned by the gate user or root and must prevent
replacement by another OS user. Gate/root-owned sticky directories such as
`/private/tmp` are allowed. The gate checks both the configured location and its
resolved target, then launches the resolved executable. Directory aliases such as
Swift's `.build/release` remain usable when their containing directories are safe.
When using stack commands, these gate-only keys can also be stored in the local
`stack.env`; the settings API refuses changes to the executable path and its pin.
Core never talks to the Helper: it uses the gate's HTTP data-plane read routes
`GET /apple/calendars`, `/apple/reminder-lists`, `/apple/events`, and
`/apple/reminders`, and only the gate connects to the agent's socket. The stack sets
the gate's `EIDO_EVENTKIT_HELPER_SOCKET` to `<stack dir>/run/eventkit-helper/helper.sock`
whenever `EIDO_EVENTKIT_HELPER` is set. The gate refuses a socket, or any directory
above it, that is not its own user's or root's, or that others can write, at start
and again before every connect; the socket may be absent at start. Before every call
it checks the pinned binary on disk as above and asks the agent for its build hash
(`status`), and sends nothing more unless that equals the pin: an agent still running
an old build is refused (`unavailable`) until it reloads. The socket carries no
credential. The Apple read client allows 35 seconds per call, covering the agent's
30-second limit per EventKit call. The gate has at most four calls open at once and
refuses one beyond that with `unavailable` instead of queueing it. When nothing
answers on the socket (the agent is not loaded, or is restarting) the call is
`session_unavailable`: the connector is marked unavailable without counting a
failure, and `connect apple-eventkit` says to load the agent
([ADR 0020](../../docs/adr/0020-helper-launchagent.md)).

The Helper needs full Calendar and Reminder access. The owner explicitly grants
access before enabling the connector:

```sh
pnpm install:eventkit-helper --authorize
```

It builds nothing. It loads `eido-helper --authorize` as a one-shot launchd job
(`com.eido.eventkit-helper.authorize`), so macOS shows its privacy prompts for
eido-helper and records the grant for eido-helper, the process the agent runs. It
waits up to five minutes for the answer, prints each grant as allowed or refused,
then unloads the job and removes its plist. The Helper's only stdout for
`--authorize` is `{"calendars":true,"reminders":true}` (each value reflects the
actual grant). Running `eido-helper --authorize` from a terminal does not cover the
agent: macOS credits a terminal run to the terminal app. A Helper the gate spawned
was credited to node, which is why the gate no longer starts it (#1259, #1263).
Rebuilding, moving or signing the Helper can require a fresh grant; the agent opens
EventKit afresh for each call, so a new grant needs no restart.
Normal protocol requests never request permission: they return `permission_denied`
unless the relevant full-access grant already exists. Permissions can also be
reviewed in System Settings, Privacy & Security, Calendars and Reminders.

After configuring and authorizing the installed binary, start or restart the gate.
The gate pins `apple-eventkit` the first time it is checked (the control-socket
check below), from the reviewed manifest committed under
`packages/schemas/manifests/`; no passkey or credential is needed. See
[`docs/gate-signed-control-changes.md`](../../docs/gate-signed-control-changes.md).

If a read was attempted before permission was granted, the connector records
`auth_failed` and stays disabled. After granting access, an explicit owner check
through the gate's local control socket re-enables it and checks both grants:

```sh
curl --fail --silent --show-error --unix-socket "$EIDO_GATE_CONTROL_SOCKET" \
  --request POST http://localhost/connectors/apple-eventkit/connected
```

Run this as the gate user with the running gate's control socket path. The check
returns connector health, never calendar or reminder contents. A missing or
drifted manifest cannot be recovered this way; review and re-pin it on Connectors first.

The automated tests use an in-memory fake store. They do not request TCC access,
read real calendars, or write real reminders. A successful native build proves
linkage, not a live permission grant or successful upstream operation. Live
verification runs on the intended Mac host against a dedicated synthetic calendar
and reminder list only, deleted afterwards; do not capture personal content in
issue comments or logs.

## Live EventKit check (#766)

This is the owner's run of the live checks for #79 and #766, on the Mac host, with a
signed Helper that holds the Calendar grant. Everything below uses a scratch
calendar and invented titles. Record counts and pass or fail in #766; never paste
titles, notes, locations or ids from a real calendar.

Setup, the permission grant and the pin are in
[Build and permission setup](#build-and-permission-setup). The commands that
check connector health (`/connectors/apple-eventkit/connected`), find the calendar
id with `list_calendars`, set `EIDO_APPLE_CALENDARS` to that one id and read
`list_events` by hand are in the "Live check (#766)" section of
[`infra/connectors.md`](../../infra/connectors.md); do its steps 1 to 4 first. Do
not run the stack on a host you use for anything else: use a disposable macOS user,
non-default ports and a temporary data directory.

Create these in the calendar named `Eido synthetic` (and no other events in it).
Four items come from three events, because a repeating event is read as one item
per occurrence:

| Event     | Create it as                                     | Items |
| --------- | ------------------------------------------------ | ----- |
| plain     | one event tomorrow, 09:00 to 09:30               | 1     |
| all-day   | an all-day event the day after tomorrow          | 1     |
| repeating | weekly from tomorrow, ending after 2 occurrences | 2     |

Then run the sequence. Each row is read from the `apple_calendar_synced` line that
core logs after a sync (every five minutes). The fields are counts only; the line
carries no title. `skipped` and `dropped` stay 0 throughout.

| Step | Do                                                                     | Expect in the log                      | Index afterwards              |
| ---- | ---------------------------------------------------------------------- | -------------------------------------- | ----------------------------- |
| 1    | Wait for the first sync after creating the events.                     | `fetched` 4, `ingested` 4, `retired` 0 | 4 live items for the calendar |
| 2    | Change nothing; wait for the next sync.                                | `fetched` 4, `ingested` 0, `retired` 0 | unchanged                     |
| 3    | Delete the plain event; wait for the next sync.                        | `fetched` 3, `ingested` 0, `retired` 1 | 3 live items                  |
| 4    | Add an event that started 15 days ago and ends tomorrow; wait.         | `fetched` 4, `ingested` 1, `retired` 0 | 4 live items                  |
| 5    | Delete that event; wait.                                               | `fetched` 3, `ingested` 0, `retired` 1 | 3 live items                  |
| 6    | Delete the calendar; set `EIDO_APPLE_CALENDARS` back and restart core. | none                                   | none                          |

Step 4 is the #774 check: EventKit's `predicateForEvents` returns an event that
overlaps the window, and core retires such an event when a whole read no longer
returns it. Hand-run `list_events` over the same window first and count that it
includes the long event. No other calendar may appear in any log line. With no
default or assigned entity nothing is stored and `ingested` is 0.

The #816 check needs four more events, read by hand with `list_events` and then
through the gate's `GET /apple/events`: a plain event, an event with an invited
attendee, a repeating event, and one occurrence of it edited on its own. Expect
`hasAttendees` true only on the invited event and `recurring` true on the last two,
which also carry `recurrence:` ids.

Writes go through the request box, which proposes Apple event and reminder
intents (`apple.event_create`, `apple.event_update`, `apple.reminder_create`,
`apple.reminder_complete`) while `EIDO_APPLE_CALENDARS` is set. Run them against
the scratch calendar and a scratch Reminders list named `Eido synthetic`:

1. Ask for a new event in the scratch calendar, approve it with the passkey. Pass:
   the event appears in Calendar.app, and `/activity` lists the executed intent
   (its audit row).
2. Ask to change that event's time, approve. Pass: Calendar.app shows the new time.
3. Ask for a reminder in the scratch list, approve, then ask to complete it and
   approve. Pass: Reminders.app shows it created, then completed.
4. Deletes: nothing offers one, and that is the pass. The Helper has no delete operation and no
   `apple.*` delete kind exists (#890 was closed as not planned). Do not call the
   Helper's operations by hand in place of these steps; that skips the approval the
   check is about.

### What the automated tests cover and what only the live run proves

`sync.test.ts` in `packages/core/src/connectors/apple-calendar` replays the
sequence against a fake gate read client (the describe block "the live check
sequence (#766)": steps 1 to 3 in one test, steps 4 and 5 in another). It asserts
the `fetched`, `ingested` and `retired` counts of those steps from core's side, and
that core reads only the enabled calendar over the 14-day to 180-day window. The
Helper's own tests (`swift test --package-path apps/helper`) run against an
in-memory fake store and cover its protocol, range and all-day rules,
recurrence and attendee flags, skipped-item counts and the refusal of delete.
Neither touches a real calendar database or a macOS permission.

Only a signed Helper with the Calendar grant, reading a real calendar, can show:

- the grant is attributed to the exact installed binary and launch context, and
  a missing grant returns `permission_denied` rather than an empty calendar;
- EventKit's `predicateForEvents` returns an event that started before the window
  and ends inside it (the fake store returns whatever the test puts in it);
- EventKit expands a repeating series into occurrences with the
  `recurrence:<id>:<UTC start>` ids the Helper builds, and a detached occurrence is
  read as its own item;
- `hasAttendees` and `recurring` come out right for events created by Calendar.app;
- an all-day event lands on its own date on the host's time zone and daylight
  saving rules;
- a read of a real store finishes inside the Helper's 30-second limit.

That is the accepted limit of the automated work: these six points stay with the
owner's run, recorded in #766, and are not claimed by any test.

## EventKit request protocol

The gate sends one EventKit request as the `request` of an `eventkit` frame on the
agent's socket (or the session bridge's, see [Operations](#operations)), and the
answer is one JSON object. There is no stdin mode: started without
`--eventkit-agent`, `--bridge` or `--authorize`, the Helper prints
`{"ok":false,"code":"invalid_request"}` and exits 1. There are no protocol logs or
native error details. Requests and responses are each limited to 1 MiB. Unknown fields,
unknown operations, invalid types, invalid dates, and missing required fields are
rejected. No operation accepts a token or approval signature; approval verification
belongs to the gate.

Every request is `{"operation":"<operation>","args":{...}}`:

| Operation             | Required arguments                                    | Optional arguments  |
| --------------------- | ----------------------------------------------------- | ------------------- |
| `list_calendars`      | none                                                  | none                |
| `list_reminder_lists` | none                                                  | none                |
| `list_events`         | `calendarId`, `start`, `end`                          | none                |
| `list_reminders`      | `listId`, `completedSince`                            | none                |
| `create_event`        | `calendarId`, `title`, `start`, `end`, `allDay`       | `location`, `notes` |
| `update_event`        | `id`, `calendarId`, `title`, `start`, `end`, `allDay` | `location`, `notes` |
| `create_reminder`     | `listId`, `title`                                     | `notes`, `due`      |
| `complete_reminder`   | `id`                                                  | none                |

Dates are full ISO 8601 timestamps with an explicit timezone; fractional seconds
are accepted. Responses emit UTC timestamps with milliseconds, except all-day event
bounds (below). Timed event intervals must have a strictly later end, and read
intervals may span at most 366 days.

All-day events (`allDay: true`) are dates in the host's timezone. Their `start`
and `end` are midnights written exactly as `YYYY-MM-DDT00:00:00` plus an offset;
only the date as written is used, and the offset is ignored. `start` is the first
day and `end` the day after the last day, so a one-day event on 15 January is
`"start":"2026-01-15T00:00:00Z","end":"2026-01-16T00:00:00Z"`, and it lands on
15 January whether the host is behind or ahead of UTC. Any other time, or an end
date not after the start date, is `invalid_request`; the gate refuses the same
intents before approval. Event reads return all-day bounds the same way: local
midnight with the host's offset, so the date as written is the local date and the
value can be sent back unchanged in an update.

A reminder `due` is an instant. The Helper stores it as the wall-clock date and
time that instant has in the host's timezone, so `2026-01-15T09:00:00-08:00` on a
Pacific host is due at 09:00 on 15 January.
Reminder reads return all incomplete items and completed items whose completion
timestamp is at or after `completedSince`. Items with unknown completion timestamps
are not represented as recently completed. `completedSince` may be at most 366 days
before the request (the same span as an event read window); an older cutoff is
refused with `invalid_request`, by the gate's `GET /apple/reminders` route before
the Helper starts and by the Helper itself. When a list's completed history in
that window exceeds the item or byte bound, read its incomplete reminders alone
by passing the request time (or later) as `completedSince`, then narrow the
window to read recent completions. Date-only Reminder due dates are
interpreted at midnight in their recorded timezone, or the host timezone when
EventKit supplies none, and returned as UTC.

Input IDs are nonempty and at most 1024 Unicode scalars; titles are nonempty and
at most 200, notes at most 20000, and locations at most 500. Empty location or
notes strings clear those fields. An update is a full replacement of its editable
fields: omitted location/notes clear them, while attendees, alarms, and other
unrepresented properties remain as stored. An update keeps the event in its
calendar: a different `calendarId` is refused with `unsupported_event`, since a
move can change accounts. Events with attendees cannot be updated, since saving
them may send attendees an update. Recurring and detached events cannot be
updated; this prevents unintended series changes. An update may carry
`modifiedAt`, the event's last-modified time from an earlier read: when it does
and the stored event's differs (or EventKit reports none), the update is refused
with `event_changed` and nothing is saved, so an approved replacement never
overwrites an edit made after it was proposed. Reminder completion changes
only its completion state.

Success is `{"ok":true,"result":...}`. Results have these shapes:

- Calendar and reminder-list reads: `{"calendars":[{"id":"...","title":"...","writable":true}],"skipped":0}`.
- Event reads: `{"events":[{"id":"...","calendarId":"...","title":"...","start":"...","end":"...","allDay":false,"location":null,"notes":null,"modifiedAt":null,"hasAttendees":false,"recurring":false}],"skipped":0}`.
- Reminder reads: `{"reminders":[{"id":"...","listId":"...","title":"...","notes":null,"due":null,"completed":false,"completedAt":null,"modifiedAt":null}],"skipped":0}`.
- Writes: `{"id":"..."}`.

Event reads report whether `update_event` would refuse an event, so a caller
need not try it: `hasAttendees` is true when the event has attendees, and
`recurring` is true when it belongs to a series (it has recurrence rules or is a
detached occurrence; its id then carries the `recurrence:` prefix). Both are
always present on every event. The gate rejects an event reply that omits them,
so a Helper built before these fields must be rebuilt.

Nullable fields are always present. Upstream titles may be empty and are bounded
at 2000 Unicode scalars; output notes and locations at 20000; IDs at 1024. An
upstream item that fails these checks (an empty or over-long ID, an over-long
field, a NUL character, or an unparsable date) is left out of the read and counted
in `skipped`, so one malformed item does not fail the whole read and none is
dropped unreported. The gate's `GET /apple/*` replies always carry `skipped`, and
its audit row records the count. Lists have at most 2000 returned items. An
oversized result returns `unavailable`, never silently truncated data. Split event read windows or narrow the upstream calendar/list
when the result exceeds a bound. There is no pagination claim.

Failure is `{"ok":false,"code":"..."}`. Codes are `invalid_request`,
`permission_denied`, `not_found`, `read_only`, `unsupported_event`,
`event_changed`, and `unavailable`. Errors never echo request values, paths, or OS error messages.

## Identity and authority limits

Calendar IDs are EventKit `calendarIdentifier` values. Ordinary event and reminder
IDs are local `calendarItemIdentifier` values. Recurring event instances are
readable with opaque IDs of the form
`recurrence:<calendarItemIdentifier>:<original-occurrence-start-in-UTC>`; these
are intentionally refused by `update_event`. These Apple identifiers are local
to the EventKit store and are **not Proton iCalendar UIDs**. Sync implementations
must retain the source and calendar with the ID. A full resync may be needed when
the underlying account is removed, migrated, or re-added.

Private pipes prevent a public helper write endpoint. They do not isolate the
helper from arbitrary code running as the same OS user: that code may start the
executable with the same EventKit grant. The gate owns write authorization at the
application boundary; enforcing a separate OS principal and restricting executable
access are host-isolation work in #70. This adapter does not assert those host
controls are installed. It does not itself implement ingestion, Today rows, or
source-aware proposal routing; those belong to #79 and #746.

## Session bridge mode

The gate runs as its own OS user (`_eidogate`), outside the owner's login session,
so it cannot reach EventKit grants, Things automation, or the owner's file roots
directly. The session bridge is an agent mode of this executable that runs as the
owner, started by a LaunchAgent (#827), and does those operations for the gate
over a Unix socket (decision in #781). It holds no tokens and makes no approval,
policy, or audit decision: the gate has already verified the signed approval and
written the audit row before it calls, and it parses every response again.

```sh
eido-helper --bridge \
  --socket <absolute path> \
  --peer-user <gate user name> \
  --things-scripts <absolute directory> \
  --file-helper <absolute path> \
  --file-helper-sha256 <lowercase hex> \
  [--file-roots <absolute path>] \
  [--file-helper-copy-dir <absolute directory>] \
  [--idempotency-dir <absolute directory>] \
  [--inference-socket <absolute path> --inference-peer-user <core user name>]
```

Each flag is given once, in any order. All but `--file-roots`,
`--file-helper-copy-dir`, `--idempotency-dir` and the pair `--inference-socket` and
`--inference-peer-user` (both or neither; see [On-device model](#on-device-model)) are required;
anything else writes `invalid_request` to stdout and exits 1. At start the
bridge, in this order:

1. hashes its own executable (see [`status`](#operations)); it does not start if it cannot;
2. resolves `--peer-user` to a uid once (a later rename does not change it);
3. reads every Things script in the table below from `--things-scripts`, checks
   each file's SHA-256 against the hash built into the bridge, and keeps the
   checked bytes in memory;
4. opens the idempotency journal (see [Idempotency keys](#idempotency-keys));
5. reads `--file-helper` once and checks its SHA-256 against
   `--file-helper-sha256`, then runs from a private copy of those bytes (see
   [The file helper's private copy](#the-file-helpers-private-copy));
6. reads the owner's approved file roots from `--file-roots` (see
   [Approved file roots](#approved-file-roots)). Without the flag no root is
   approved and every `file` op is refused; the bridge then writes the notice
   `file_roots_absent` to stderr, or `file_roots_empty` for a list with no
   roots, and goes on starting;
7. checks the socket's directory and binds the socket with mode `0600`. The
   directory (the last component of the path, not followed if it is a link) must
   be a real directory owned by the bridge's user with no group or other write
   bit, or the start is refused as `socket_unsafe`: anyone who could write there
   could swap the socket for their own. A stale socket at the path is replaced
   only when the bridge's user owns it (another owner is `socket_unsafe`); a
   socket that still accepts connections (another bridge) or any other kind of
   file there is refused.

Any failure stops the start before the socket exists: the bridge writes one code
to stderr (`peer_user_unknown`, `things_scripts_mismatch`, `file_helper_mismatch`,
`file_helper_copy_unsafe`, `file_helper_copy_failed`, `file_roots_unsafe`,
`file_roots_invalid`, `idempotency_journal_unsafe`, `idempotency_journal_failed`,
`build_hash_unavailable`, `socket_unsafe`, or `socket_failed`) and exits 1, leaving no socket and no
private copy behind. A socket path longer than the Unix limit (about 100 bytes, set by the stack dir's
length) is `socket_failed`: use a shorter stack dir. It never serves with a partial table. It does not
watch its parent (launchd). SIGTERM or SIGINT stops accepting and removes the
socket (unless another bridge has since replaced it, by device and inode), lets
accepted requests finish for up to 15 seconds, then ends every child still
running and gives the requests that waited on them 3 more seconds to answer.
That is 18 seconds at most, inside launchd's 20-second exit timeout, so no
osascript or file helper child outlives the bridge and a write cannot finish
after the gate has seen the dropped connection. A request whose child was ended
answers `timeout` (it may have run), the same code as a child killed at its own
deadline; no new child starts once they have been ended. The bridge then deletes
its private copy of the file helper and exits 0. The signals are handled on a
queue of their own, so an EventKit call holding the main actor does not delay
them.

Each child (osascript for Things, the file helper) is started with `posix_spawn`
as the leader of its own process group, with default signal dispositions, an
empty signal mask, only descriptors 0 to 2 and `/` as its directory. Ending a
child ends its group, so a script's own children go with it, and a descendant left
in the group after the child exits is ended too. A child is signalled only while
the bridge has not reaped it, so a recycled pid is never hit.

The socket's `0600` mode admits only the owner at the file system; the ACL that
`host plane` sets on the socket's directory (#827) grants the gate user access. The bridge creates a new socket file on
every start, so that access must come from the directory (an inherited ACL), not
from an ACL set once on the socket. That is not the check that
matters: each accepted connection's peer uid is read from the kernel with
`getpeereid` before any byte is read, and a connection from any uid other than the
`--peer-user` uid is closed with no response. `getpeereid` reports the effective
uid the peer had when it connected; the bridge does not check the peer's pid,
audit token, or code signature, since uid is the boundary #781 sets (any process
running as the gate user is the gate). At most eight connections are served at
once; a ninth is closed unread, with no response.

The gate finds the bridge through two environment variables that are set
together, `EIDO_SESSION_BRIDGE_SOCKET` (the absolute socket path) and
`EIDO_SESSION_BRIDGE_UID` (the owner's numeric uid, the user the bridge runs as).
Node cannot read a socket peer's credentials, so the gate authenticates the bridge
by the directory chain: an existing socket must be owned by that uid and have no
group or world write bit, and every directory above it must be owned by that uid
or root and not be group- or world-writable (a root-owned sticky directory is the
one exception). The gate refuses to start, and refuses to connect, when any of
that fails. So the ACL that grants the gate user access must not add write access
for any other principal on the socket's directory. `host plane` sets both
variables for the gate daemon and puts the inherited ACL on the directory (see
`infra/plane-split.md`, "Session bridge").

### Framing

One request and one response per connection. A frame is a 4-byte big-endian
unsigned length followed by that many bytes of UTF-8 JSON. Requests are at most
8 MiB, and responses at most 24 MiB (an over-long response is replaced by
`unavailable`). A header naming a longer request gets `frame_too_large` without
the body being read; a zero length gets `invalid_request`. The whole request
(header and body) must arrive within 10 seconds of the peer check, or the
connection is closed with no response; the response write has its own 10-second
limit for the whole frame, not for each write: a peer that reads a little at a
time is dropped when the 10 seconds end. The bridge closes the connection after its response. Peer input is parsed, never interpolated: no request field becomes a
script, a path to run, a shell word, or an environment variable.

### Operations

Every request is an object whose `op` selects one of five entries. Unknown keys
are refused with `invalid_request`, and an unknown `op` with `unknown_op`. An
`eventkit`, `things` or `messages_send` request may also carry `idempotencyKey` (see
[Idempotency keys](#idempotency-keys)); a `messages_send` request must; a `file` request may not.

| `op`            | Fields                                        | What runs                                                 |
| --------------- | --------------------------------------------- | --------------------------------------------------------- |
| `eventkit`      | `request`: an EventKit request object         | the EventKit request service, in process                  |
| `things`        | `script`, `sha256`, `argv` (array of strings) | a pinned Things script through `osascript -`              |
| `file`          | `request`: a file-helper request              | the pinned file helper                                    |
| `messages_send` | `to`, `service`, `text`, `idempotencyKey`     | the one pinned Messages send script through `osascript -` |
| `status`        | none (`{"op":"status"}`)                      | nothing: it answers the bridge's build hash               |

**`messages_send`.** `to` is one recipient handle (1 to 320 printable ASCII
characters, no space), `service` is `iMessage` or `SMS`, `text` is 1 to 20,000
characters without NUL, and `idempotencyKey` is required: a repeat of a key whose
first attempt has no recorded outcome answers `timeout`, so a send never runs twice
(ADR 0017, decision 8). The gate names no script: the bridge runs its one built-in
script (`MessagesSendScript`, SHA-256 pinned in the source and its test) through
`/usr/bin/osascript -`, with `to`, `service` and `text` as `argv`, never spliced
into the source, environment `PATH=/usr/bin:/bin`, a 10-second limit and a 4 KiB
stdout limit. Exit 0 answers `{"ok":true,"result":{"stdoutBase64":"..."}}` and
does not mean delivered: the gate reads chat.db back through the reader's `tail`
op. A refused Automation grant answers `automation_denied`. The send needs the
Automation grant for Messages, given to the bridge from a GUI session.

**`status`.** The response is `{"ok":true,"result":{"buildSha256":"<64 lowercase hex>"}}`:
the SHA-256 of the bridge's own executable, read from the path the kernel reports
for the running process and hashed once, when the bridge starts. A bridge that
cannot read and hash itself does not start (`build_hash_unavailable`). The op
reads no calendar, runs no script and changes nothing, so it needs no key and is
safe to repeat. The gate sends it before every EventKit request and compares the
answer with `EIDO_EVENTKIT_HELPER_SHA256`, the pin of the Helper binary on disk;
the bridge is that same binary, so one pin covers both (#964). A bridge older than
this op answers `unknown_op`, which the gate treats as a mismatch.

What the pin proves, and what it does not: the process answering was started from
bytes whose SHA-256 is the pin (the bridge hashes the file it was executed from,
and the gate hashes the file at the configured path), so a bridge that is left
running after the Helper on disk was rebuilt or replaced is refused, and so is a
bridge started from an unpinned build. It does not prove the process has not been
changed since it started, and it is a report the process makes about itself: a
hostile process running as the owner that binds the socket path (the gate refuses a
socket another uid owns, `EIDO_SESSION_BRIDGE_UID`) can report any hash. The hash
check and the EventKit request also use two connections, so a bridge restarted
between them is not noticed until the next request. The bridge's own `getpeereid`
check and the socket's file-system trust remain what keeps another account out.

**`eventkit`.** The response is exactly the EventKit agent's response
(`{"ok":true,"result":...}` or `{"ok":false,"code":"..."}`) for the same
`{"operation":...,"args":...}` object, with the same validation, bounds, and
codes as the [EventKit request protocol](#eventkit-request-protocol). The EventKit
store is opened on the first `eventkit` request, so a bridge that never serves one
never opens EventKit.

The bridge stops waiting for an EventKit call after **30 seconds** and answers
`timeout`. The gate's own EventKit limit is 30 seconds (`APPLE_TIMEOUT_MS`), and it
waits `bridgeTimeout(30 s)` = 55 seconds (10 s to receive, the call, 10 s to
reply, and 5 s slack), so the bridge answers before the gate gives up. An
EventKit call cannot be cancelled: the store may finish the write after the bridge
has answered, so `timeout` means the event or reminder may exist. The gate records
it as an unknown outcome, never a failure. A call that finishes late is recorded
in the journal (see below), so a retry with the same key is answered with the
call's real result.

**`things`.** `script` must name an entry in the table and `sha256` must equal its
built-in hash, or the request is `unknown_script`. `argv` must have exactly the
listed number of strings, each at most 65536 Unicode scalars with no NUL and 512 KiB of UTF-8 in all
(macOS allows 1 MiB of arguments), or the request is `invalid_request`. The bridge pipes the script bytes it checked at
start to `/usr/bin/osascript -` on stdin, with `argv` after the `-` (so an
argument that looks like an `osascript` flag is only an argument to the script's
`on run argv`), environment `PATH=/usr/bin:/bin`, a 10-second limit, and a 5 MiB
stdout limit, as the gate's own Things runner uses. Exit 0 returns
`{"ok":true,"result":{"stdoutBase64":"..."}}`. An Automation refusal (`-1743`)
returns `automation_denied`; a script killed at the 10-second limit or the 5 MiB stdout limit returns `timeout`
(it may already have run, so the gate records the write as an unknown outcome, #926, #1033);
a request whose `idempotencyKey` was already claimed with no outcome recorded also returns
`timeout` (see [Idempotency keys](#idempotency-keys)); any other
failure returns `unavailable`, which proves nothing ran. Stderr is never returned. `add-todo` and `add-project` open a Things URL
for evening and checklists; if anything fails after that open they exit 0 and print the
fixed marker `eido:outcome_unknown`, which the gate records as an unknown outcome, never a
failure, so the write is not run twice.

This evening is add-only by design: changing an existing item through the Things URL scheme
needs a Things auth token and the gate holds none (#1005), so the schemas reject `evening` on
`things.update_todo` and `things.schedule_todo`.

The table is the scripts in `packages/gate/src/internal/things/scripts/` with the
argument counts the gate passes them. A changed script needs a new hash in
`Sources/EidoHelperKit/Bridge.swift` and a new bridge build; a test fails when
the table and the directory differ.

| Script            | Arguments | SHA-256                                                            |
| ----------------- | --------- | ------------------------------------------------------------------ |
| `add-project`     | 7         | `7249f51cb0579ffbd0b0e3318a9922ee3c428c3870ed91e90d7ecdcbbb3aa5ed` |
| `add-todo`        | 8         | `e78cd5d0e9c8fd1b697799c000ea9c95d5d824784d7721a07255e3b899ab341b` |
| `cancel-todo`     | 1         | `43aee049e865ca8281dfbbe4dd9632f580aac13a507eda3619090a3fbb65225a` |
| `complete-todo`   | 1         | `7add17bfaf9345775b29c8d96bf0a466461c3739eb35bb17ad1ffd6953c95363` |
| `get-project`     | 1         | `6bfc1420ec7ce50cf67f60ddf439eb3b36523647360952b26e38a9976958fc00` |
| `get-todo`        | 1         | `26a7d607992e9d6a3ee854120210dcbebdb25e1dd119a04cee34e00687b6746e` |
| `list-areas`      | 0         | `9a55833b22dc537d9472b9f97e625d0c24f898e88bb9ce275bc47dbc193ef390` |
| `list-deadline`   | 1         | `8d5a041ba9785a10a1790dabc81947999d969907a3c8d7d2fafc74fea72e4ee2` |
| `list-projects`   | 1         | `c23bc2cb30d1bcffbbbbe64313cb70a6fb2fb8b0adc4505695725986a11dfd75` |
| `list-tags`       | 0         | `2a7a7f473f2cbfd0abcdfecd11b192a43bc438b2bc4d68ecfea2d371ceb5bcbe` |
| `list-todos`      | 1         | `bb4515744a8f4cc4cc4494afb158e79a8a493c0085509605fdbafc044185af84` |
| `read-item-state` | 1         | `f67554c05b69aa9b80979c4b99d57abc26312ca472e88f0106b4fb35a6f8df85` |
| `restore-item`    | 9         | `676020cb066a668191eec4c890cd5d937fccbc47c969564c12e58b76091c7ad3` |
| `schedule-todo`   | 2         | `864798ef4c98f3f1f997ce347335008043b4827aa7a6abb3b30448a3436b8512` |
| `update-todo`     | 9         | `447f30b4ee81751a6743478f33f37fbc99ae56f5d0c0bf91c5a3a04c73ae05f4` |

**`file`.** `request` is one request to the file helper (ADR 0006), checked
against the bridge's copy of `gate-file-helper-request` in `packages/schemas`:

| File op    | Fields                                                      |
| ---------- | ----------------------------------------------------------- |
| `identify` | `path`                                                      |
| `list`     | `root`, `path` (may be empty)                               |
| `read`     | `root`, `path`, `maxBytes`                                  |
| `create`   | `root`, `path`, `contentBase64`                             |
| `move`     | `root`, `from`, `to`                                        |
| `trash`    | `root`, `path`, `trashName`, and optionally `contentSha256` |
| `restore`  | `root`, `trashName`, `path`                                 |

`root` is exactly `{path, dev, ino, trashDir}`: `dev` and `ino` are 1 to 40
lowercase hex digits, and `trashDir` is 1 to 64 of `A-Z a-z 0-9 . _ -`, not ending
in `.`. Paths are 1 to 4096 Unicode scalars, `trashName` 1 to 255,
`contentBase64` at most 4,000,000, all without NUL; `contentSha256` 64 lowercase hex digits; `maxBytes` is an integer from
1 to 8388608. An op outside the table is `unknown_op`; a missing, extra, or
invalid field is `invalid_request`. The bridge rebuilds the request from these
fields alone, serializes it with sorted keys, and writes it to the helper's stdin.
The bridge runs only its private copy of the helper (never `--file-helper`
itself), with no arguments and an empty environment, after checking that the
copy is still the file it made at start and still has the pinned SHA-256 (a
changed copy is `unavailable` and never runs),
with a 30-second limit for the whole op and the gate's stdout limits (12 MiB for `read`, 512 KiB
for `list`, 64 KiB otherwise). Exit 0 returns
`{"ok":true,"result":{"stdoutBase64":"..."}}` with the helper's own JSON response
inside; anything else is `unavailable`. The helper confines every path to the
root, as it does for the gate today.

The 30 seconds cover the work before the child starts as well (the approved-roots
check and the helper's hash check), which the gate's 55-second wait counts as part
of the same budget. The child gets what is left of the 30 seconds, at most its own
30-second limit. If the budget is already spent before the child would start, the
bridge does not start it and answers `unavailable`, and logs `file op not run:
budget spent before the helper started` to stderr; nothing ran.

The request may also carry `"sha256"`, the file helper's SHA-256 the caller
pinned: `{"op":"file","request":{...},"sha256":"<64 lowercase hex>"}`. A value
other than the bridge's own `--file-helper-sha256` is `unavailable`, refused
before the roots check and without starting anything; a value that is not 64
lowercase hex digits is `invalid_request`. The gate always sends it; without the
field the bridge runs its own pinned helper.

Before any of that, the request's `root` must be one the owner approved: its
`path`, `dev` and `ino` must equal one entry in the approved list, and the
directory at that path, opened now from `/` one component at a time without
following symbolic links, must have that device, inode and canonical path.
`identify` is admitted only for a `path` that is exactly an approved root, and
only while that directory still has the listed identity. Anything else is
`root_not_approved`, and the file helper is not started (#865).

### Idempotency keys

The gate sends the key of the intent it is executing (`<id>`, or `<id>:undo` for an
undo) with every EventKit and Things **write**, as `"idempotencyKey"` on the
request next to `op` (#911):
`{"op":"eventkit","request":{...},"idempotencyKey":"<key>"}`. A key is 1 to 256
bytes, each a printable ASCII character from `!` to `~`; anything else is
`invalid_request`. The key is only read for the writes: `create_event`,
`update_event`, `create_reminder` and `complete_reminder`, and the Things scripts
`add-project`, `add-todo`, `cancel-todo`, `complete-todo`, `restore-item`,
`schedule-todo` and `update-todo`. On a read it is ignored, and a keyless write
runs as before.

The bridge records every keyed write in a journal and never runs a key twice:

| What the journal holds for the key    | What the bridge does                               |
| ------------------------------------- | -------------------------------------------------- |
| nothing                               | claims the key, runs the write, records its answer |
| an answer                             | sends that same answer again; nothing runs         |
| a claim with no answer                | `timeout`; nothing runs                            |
| nothing, and the claim cannot be made | `unavailable`; nothing runs                        |

A claim with no answer is a first request still in flight, or one the bridge never
finished because the helper stopped; either way what happened to the write is
unknown, which is what `timeout` tells the gate. The answer recorded for a write is
the one the first request got, including a `timeout` for a call that ran over the
limit, and the late result of an EventKit call that finished after that. The
bridge does not start without its journal.

**The journal is on disk, not in memory**, because the case that matters is a helper
restart (an update, a crash, a log-out) between the first request and the gate's
retry. A memory-only journal would forget the key and run the write a second time.
With the file, the claim made before the restart still refuses. The cost is that
a claim whose write never ran (the helper stopped between the claim and the call) is
also refused, so that write is not retried automatically and the owner sees it as
an unknown outcome. The gate's own execution log is the first guard against a
repeat; the journal is the second, at the point that can no longer be undone.

It is one file per key in `--idempotency-dir`, or in the user's cache directory when
the flag is absent, in a directory named `eido-idempotency` (the bridge) or
`eido-helper-idempotency` (the EventKit agent, whose LaunchAgent passes no
`--idempotency-dir`). The name is the
SHA-256 of the key, so a key never becomes a path. The directory's parent is
checked as the file helper's copy directory is (owned by the user, no group or
other write bit, no unsafe ancestor, no foreign ACL entry, a local volume), and the
journal directory itself must be mode `0700` and owned by the user, or the bridge
does not start (`idempotency_journal_unsafe`, or `idempotency_journal_failed` when
it cannot be made or opened). A file is created exclusively with mode `0600` and
flushed before the write runs, and the answer replaces it by rename, so a crash
leaves either the claim or the whole answer. Entries older than 30 days are removed
when the bridge starts, together with any half-written file. A `file` op carries no
key.

### Approved file roots

The owner decides which directories the gate may reach through the bridge
(decision in #865). The list is a JSON file the bridge reads once, at start,
from `--file-roots`:

```json
{
  "roots": [
    {
      "path": "/Users/example/Documents/Notes",
      "dev": "16777232",
      "ino": "1234567"
    }
  ]
}
```

- `path` is absolute and canonical: no symbolic link anywhere in it, no empty,
  `.` or `..` component, no trailing `/`, under 1024 bytes. A path is listed at
  most once. Get it with `realpath <dir>` (for example `/tmp` is
  `/private/tmp`), and keep the case and Unicode normalization the directory has
  on disk: paths are compared byte for byte, so `café` written with a combining
  accent is not the same root as `café` with a precomposed one.
- `dev` and `ino` are the directory's device and inode in decimal, with no
  leading zeros, as `stat -f '%d %i' <path>` prints them and as the file helper's
  `identify` returns them on macOS. A root that is removed and created again has
  a new inode, so it must be approved again.
- Keys other than `roots`, `path`, `dev` and `ino` are refused. A key repeated
  in one object keeps its first value. `{"roots":[]}` approves nothing.

`--file-roots` must be an absolute path to the file. The bridge resolves the
file's parent directory with `realpath`, then opens `/` and each directory of
that resolved path one at a time without following symbolic links, and opens
the file itself the same way. Each directory must be owned by root or by the
user the bridge runs as, have no group or other write bit unless it is sticky
(as `/tmp` is), and have no access control list entry that allows a write. The
file must be a regular file with one hard link, owned by the user the bridge
runs as, with no group or other write bit (`chmod 600` is the intent) and no
access control list entry that allows a write; deny-only entries are accepted.
Its type, links, ownership, mode and ACL are read from the same open descriptor
the list is read from. The volume of the list and of each directory above it
must also report owners truthfully: one mounted with ownership ignored
(`MNT_IGNORE_OWNERSHIP`, an external drive with "Ignore ownership on volume")
shows every file as owned by the current user, so the owner check would prove
nothing there. The bridge reads the mount flags with `fstatfs` on the open
descriptors, and refuses the list when that flag is set or the flags cannot be
read. Keep the list on the boot volume. A list that fails those checks stops
the start with `file_roots_unsafe`; a relative path, a missing, unreadable, malformed, or
over-1-MiB list stops it with `file_roots_invalid`. A change to the list takes
effect when the bridge is restarted. The LaunchAgent in #827 will pass the flag.

To approve a new root:

1. add its entry to the list;
2. restart the bridge;
3. approve the folder in the web UI. The gate identifies the folder through the
   bridge, and the bridge identifies only a listed root, so until steps 1 and 2
   are done the gate answers `root_not_approved` (422) and stores nothing.

What the check closes, and what it does not:

- A root swapped after the bridge's check is still refused: the file helper
  opens the root again without following links and compares its device and inode
  with the request's, which the bridge has already required to equal the owner's
  entry. The bridge does not hand its open descriptor to the helper.
- The approval is by path, device and inode. If an approved directory is deleted
  and the file system later reuses its inode number for a new directory at the
  same path, the new directory is admitted.
- The identity is the device and inode, not the volume. Removable and
  remountable volumes are not told apart: another volume mounted at the same path
  whose directory has the same device and inode numbers is admitted. No volume
  UUID is checked (decision in #897).
- Another user cannot replace or edit the list: every directory to it and the
  file itself are checked for ownership, write bits, ACLs and extra hard links.
  A process running as the owner can still change the list; it already has the
  owner's files.

### The file helper's private copy

The bridge never runs the binary at `--file-helper`. At start it opens that path
once, without following a symbolic link at its last component, requires a
regular file of at most 256 MiB, reads it and checks the bytes against
`--file-helper-sha256` (`file_helper_mismatch` otherwise). It then:

1. opens the copy directory (`--file-helper-copy-dir`, or the user's cache
   directory from `confstr(_CS_DARWIN_USER_CACHE_DIR)` when the flag is absent)
   without following a symbolic link, and checks its owner, mode, volume and ACL
   (see below);
2. removes private directories (`eido-file-helper.*`) a bridge that did not stop
   cleanly left there. A directory another running bridge still holds (an
   exclusive `flock`) is kept;
3. creates a new directory `eido-tmp.<random>` with mode `0700`, takes its
   exclusive `flock`, and only then renames it to `eido-file-helper.<random>`
   (`renameatx_np` with `RENAME_EXCL`, so a taken name is never replaced). The
   lock is held for the life of the bridge. Step 2 only lists
   `eido-file-helper.*`, so a bridge starting at the same moment cannot remove a
   directory that exists but is not yet locked;
4. creates `file-helper` in it exclusively (`O_CREAT | O_EXCL`, no symbolic link
   followed), writes the bytes it hashed in memory, and sets mode `0500`;
5. reads the copy back through a new descriptor and checks it against the pin
   again (`file_helper_copy_failed` otherwise). The copy is hashed in 64 KiB
   pieces, so it is never held in memory a second time.

Before every `file` op the copy is opened again and must be the same file
(device and inode), with one link, owner and mode `0500`, and the pinned
SHA-256, hashed in 64 KiB pieces as at start; otherwise the op is `unavailable`
and nothing runs. The bridge then logs one line on standard error, which launchd
keeps: `eido-helper: file helper copy not run: <reason>`, where the reason is one
of `removed`, `unopenable`, `replaced`, `mode_changed`, `unreadable` or
`bytes_changed`. The line carries no path and no request value.

**ACLs.** The copy directory and every directory above it must carry no ACL
entry that allows a principal other than the bridge's user or root to write
data, add a file or subdirectory, delete the directory or an entry in it, or
change its attributes, security or owner (`add_file`, `add_subdirectory`,
`delete`, `delete_child`, `writeattr`, `writesecurity`, `chown`). An allow entry
for a group, or for a GUID that cannot be resolved to a user, counts as another
principal. Deny entries (the home directory's default is `everyone deny delete`)
and allow entries that only read or search pass. An ACL that cannot be read
fails the start. The result is `file_helper_copy_unsafe`. The check does not
evaluate the order of deny and allow entries: an allow entry for another
principal fails the start even when a deny entry before it would cancel it.

**Location requirements.** The original `--file-helper` needs only to be a
regular file the bridge's user can read, not a symbolic link at its last
component; replacing it after start changes nothing until the next start. The
copy directory must be a directory (not a symbolic link) owned by the bridge's
user with no group or other write bit, and every directory above it must be owned
by root or that user and be writable by no one else unless it is sticky (as
`/private/tmp` is). It must be on a local volume that honours ownership and
allows exec: not a network volume, not `noexec`, and not an external disk with
"Ignore ownership on this volume" set (the default for external disks), where
every local user counts as the owner. Otherwise the start fails with `file_helper_copy_unsafe`; a
missing copy directory is `file_helper_copy_failed`. The default cache directory
under `/var/folders` meets this.

**What this closes.** A binary replaced or changed at `--file-helper` after start
is never run. There is no gap between the check and the copy: the bytes hashed are
the bytes written. No other user can create, replace, or rename the copy or its
directory.

**What remains.** A process running as the bridge's own user (or root) can still
change the copy between the check before a run and the `exec`, since macOS has no
`fexecve`; such a process can already act as the owner. A bridge that is killed
between creating `eido-tmp.<random>` and the rename leaves that empty directory
behind; nothing removes it, and it holds no file. The gate's own file helper
runner (`packages/gate`) still hashes and then runs by path; that is #903. The
gate sends its pin on every file request, so a gate and bridge pinned to
different helpers fail closed.

**Descriptors in a child.** The runner starts every child with Foundation's
`Process`. On macOS 27.2.1 it spawns with `POSIX_SPAWN_CLOEXEC_DEFAULT`, so a child
holds only its own three standard descriptors: not the parent's pipes made
without close-on-exec, and not the pipes of a sibling request running at the same
time. A control with a raw `posix_spawn` that sets no such flag does hand those
pipes to the child, so the probe can detect a leak. Nothing is changed in the
runner; the tests would fail if a macOS release started leaking.

**What the tests do not prove.** The ACL tests add entries with `chmod +a` to
directories the test owns; they do not run against the real home directory's ACL
or a directory with an ACL the test user cannot create. The concurrent-start race
is tested deterministically by running a whole second start inside the window
between `mkdirat` and `flock` through a test hook, and by starting two installs at
once 40 times, which fails only if the timing lines up. The memory test measures
the process footprint while hashing a 96 MiB file and is an upper bound, not an
exact figure. The descriptor test was run on macOS 27.2.1 only.

### Errors

Failure is `{"ok":false,"code":"..."}` and never echoes request values, paths, or
OS messages. Bridge codes are `invalid_request`, `unknown_op`, `unknown_script`,
`frame_too_large`, `automation_denied`, `root_not_approved`, `timeout` (the write may have run: a Things script over its time
or output limit, an EventKit call over 30 seconds, or a repeat of a key whose first
attempt has no recorded outcome), and `unavailable`; `eventkit` responses
also carry the EventKit request codes. A refused request ends only its own connection.

### What the tests do not prove

The tests use socket pairs and sockets under `/tmp` in the test user's own
account, a fake EventKit store, and a recording double in place of `osascript` and
the file helper, except one test that starts the bridge with the real process
runner and a synthetic shell-script helper to show a replaced original never
runs. Approved roots and copy directories are synthetic temporary directories. They do not
show the uid the bridge sees when `_eidogate`
connects through the #827 ACL, which app macOS credits with the Automation and
EventKit grants when launchd starts the bridge, or how the bridge behaves while
the screen is locked or another user is switched in. Those are checked on the
host when #827 installs the LaunchAgent.

## Messages reader

`eido-messages-reader` (#1147, ADR 0017) is a separate executable in this package
that reads the Messages database (`~/Library/Messages/chat.db`) for the gate. It
does not link `EidoHelperKit`: the Full Disk Access grant it needs goes to this
binary alone, not to the EventKit helper. Its logic lives in the
`EidoMessagesReaderKit` library target. Its embedded Info.plist carries the bundle
identifier `com.eido.messages-reader` and the reason macOS shows when it asks for
Contacts.

```sh
swift build --package-path apps/helper -c release --product eido-messages-reader
apps/helper/.build/release/eido-messages-reader --socket <absolute path> --gate-uid <uid> [--gate-is-owner] [--db <absolute path>]
```

On the login stack, install it with `pnpm install:messages-reader` instead of
running it by hand (`infra/connectors.md`, "Messages"). The command keeps the
installed binary when the build is unchanged, so its Full Disk Access grant
survives.

- `--socket`: the Unix socket to serve. Its directory must be owned by the
  reader's user with mode `0700` (created with that mode when missing); the
  socket is `0600`. A live socket at the path is refused and a stale one replaced.
- `--gate-uid`: the gate's OS user.
- `--gate-is-owner`: says the gate runs as the reader's own user (the login
  stack). Required when the two uids are equal and refused when they differ.
- `--db`: the database, `~/Library/Messages/chat.db` by default.

The owner is the uid the reader runs as. A failed start writes one code to
standard error and exits 1: `invalid_arguments`, `build_hash_unavailable`,
`socket_unsafe` or `socket_failed`. SIGTERM and SIGINT stop accepting, let
accepted requests finish, remove the socket and exit.

### Peers and framing

Each connection's peer uid comes from `getpeereid`. The gate's uid may call every
operation. The owner may call `status`, `doctor` and `ask_contacts` only; anything
else answers `not_permitted`. Any other uid is disconnected without a reply. With
`--gate-is-owner` the owner is the gate, so every process the owner runs may call
every operation (ADR 0017, "Amendment: the login stack").

Frames are a 4-byte big-endian length followed by that many bytes of JSON, one
request and one reply per connection. A request over 1 MiB answers
`frame_too_large`; a client that stalls for 10 seconds is disconnected. Replies
are at most 16 MiB: a sync page that would exceed it is halved until it fits.
Replies are `{"ok":true,"result":...}` or `{"ok":false,"code":...}` with code
`invalid_request`, `frame_too_large`, `not_permitted`, `no_full_disk_access`,
`schema_mismatch` or `unavailable`. Requests and results are the
`messages-reader-*` schemas in `packages/schemas`.

### Operations

- `status`: the SHA-256 of the reader's executable, whether the database opened
  read-only, and the reader's Contacts permission (`granted`, `denied` or
  `not_asked`). It never prompts.
- `doctor`: whether the database opened, row counts of chats, messages, handles
  and attachments (null without Full Disk Access), and the Contacts permission. No
  identifiers or text, and no prompt.
- `conversations`: every chat with its guid, service, style, display name,
  participant handles, last message time and `writtenTo`: whether the owner ever
  sent a message there (a tapback or a system row does not count). A chat whose own
  service is none of iMessage, SMS and RCS has the service of its newest message.
  No message text.
- `names`: the Contacts name of each asked handle (up to 2,000) that exactly one
  name matches, and the Contacts permission. See [Names](#names).
- `ask_contacts`: when the owner was never asked, makes macOS ask for Contacts
  access and answers the permission. It waits 20 seconds for the owner and answers
  `not_asked` after that; the prompt stays open and is not repeated.
- `sync`: up to `limit` (1 to 500) messages of the named chats (up to 1,000), oldest first,
  that are new since `cursor.rowid` or edited or unsent since `cursor.changedAt`
  (Apple nanoseconds as a decimal string). A null cursor starts from the
  beginning. The reply's `nextCursor` resumes the sync and `more` says another
  page is waiting. A last page with room to spare also repeats the edits and unsends of
  the ten minutes before `cursor.changedAt`, since one can reach the Mac late with an
  earlier time; repeats never move the cursor.
- `present`: which of the given message guids are still linked to the named
  chats, so core can drop messages deleted on the Mac.
- `tail`: the newest `limit` (1 to 50) messages of the one named chat, newest
  first, in the shape `sync` returns. Each of the owner's own messages carries
  `delivery`: `sent` when chat.db has it sent without an error, `failed` when it
  carries an error, and nothing while neither is known. The gate reads it before
  and after a send to find the message it sent: `osascript` exits 0 on an
  undelivered send, so this is the only proof.

### Names

The reader takes the given name, family name, nickname, organization, phone numbers
and email addresses from Contacts, and no other field; only `handle` and `name` leave
it. It keeps them in memory until Contacts changes or five minutes pass, and then forgets
them.

- An email address matches without regard to case.
- A number saved with a `+` matches only a handle with the same digits.
- A number saved without a country code matches in the country of the Mac's region
  (System Settings, Language & Region), less a leading 0, or an equal handle that has no
  country code either. The +1 countries dial no leading 0, so there it is kept and such a
  number matches no +1 handle. The end of a longer number never matches.
- A number under seven digits, or with letters or an extension, matches nothing.
- Two contacts with different names on one number give no name.
- A name loses control, invisible and direction characters and is cut to 100
  characters. One that holds an address or a phone number is not shown, but its number still
  counts as shared.

### What it reads

The database is opened read-only and never written. A missing required table or
column answers `schema_mismatch`; a refused open answers `no_full_disk_access`.
It never reads `chat_recoverable_message_join`, so messages in Recently Deleted
are not returned.

A message's content is its `text`, or the text decoded from its
`attributedBody` typedstream when `text` holds nothing to show. An edited message
carries its current text and `editedAt`. Content is `unsent` when the sender
retracted it, `redacted` when it holds a one-time code or a sign-in link, and
`none` for an attachment-only message. When `text` holds nothing and Messages lists unsent
parts, the message is `unsent` and `attributedBody` is not read, since it can still hold
the old text. The rule for codes is written at the top of
`Redaction.swift`; its cases are in `fixtures/messages/one-time-codes.json`.
A code sent alone in a message of its own, with no word around it, is not caught: it
reads like any other number.
Tapbacks, system rows and empty rows are dropped. Attachments are
`{name, mime, bytes}` only, with stickers and hidden attachments left out. Dates
are ISO 8601 UTC.

Grant Full Disk Access to the installed `eido-messages-reader` binary in System
Settings, Privacy & Security. The reader sends nothing and has no network client.

### What the reader tests do not prove

The tests use an in-memory fake of Contacts, so they do not show the macOS prompt or a
real grant. They build synthetic `chat.db` files from column lists written to match
macOS 14 and later, and do not show the real schema on every macOS release, the
exact typedstream layout Messages writes for every kind of message, or how Full
Disk Access is credited when launchd starts the reader. Those are checked on the
host.

## On-device model

Apple's on-device language model (`SystemLanguageModel`, macOS 26 and later, about
3 billion parameters, an 8,192-token context on macOS 27.2 and 4,096 tokens on macOS 26) is a local inference provider for
core (#1064, ADR 0012, "Apple"). The helper runs one prompt on this Mac and returns
the reply. Core's `apple-on-device` provider (`packages/core/src/inference/apple.ts`)
is the client. Prompts hold mail and documents, so they never go to the gate and
never through the session bridge's operation table: the helper serves them on a
second socket, for core's OS user only.

```sh
eido-helper --bridge ... \
  --inference-socket <absolute path> \
  --inference-peer-user <core user name>
```

The two flags come together or not at all; without them no inference socket exists.
The socket is bound with mode `0600` and checks each connection's peer uid with
`getpeereid` against `--peer-user`'s uid, exactly as the bridge socket does, then
closes a connection from any other uid with no response. The directory's ACL must
admit the core user (#827). At most two connections are served at once. The
inference socket starts before the bridge and stops with it; if the bridge fails to
start, the inference socket is removed.

Framing is the bridge's: a 4-byte big-endian length, then UTF-8 JSON, one request
and one response per connection. Two operations exist:

| Request                                                                                                      | Result                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"op":"availability"}`                                                                                      | `{"available":true}`, or `{"available":false,"reason":"unsupported_os"\|"device_not_eligible"\|"apple_intelligence_not_enabled"\|"model_not_ready"\|"other"}`. It carries no text. |
| `{"op":"respond","kind":"ask.answer","prompt":"...","instructions":"...","maxTokens":512,"temperature":0.2}` | `{"text":"..."}`. `kind`, `prompt` required; the rest optional.                                                                                                                    |

`kind` is an inference task kind from `@eido/schemas`. `prompt` and `instructions`
are at most 32,768 characters and not empty, `maxTokens` is 1 to 4,096 and
`temperature` is 0 to 2; any other field or value is `invalid_request`. A reply
that is empty or over 262,144 bytes is `failed`.

Failure is `{"ok":false,"code":"..."}` with a code from `invalid_request`,
`unknown_op`, `frame_too_large`, `unavailable` (the model is not available here),
`context_exceeded` (instructions, prompt and reply do not fit the model's context),
`timeout` (no reply within 60 seconds) and `failed`. A code never echoes a request
value or reply text.

What the helper never does, and the tests hold it to:

- It makes no network call and names no network type. The only model it builds is
  `SystemLanguageModel.default`, which runs on the device. It never references a
  Private Cloud Compute model, and a model reported unavailable stays unavailable
  rather than becoming another model.
- It writes no prompt or reply text anywhere. The one log line per prompt is
  `on-device <kind>: <code>` on stderr.
- It reads the framework only behind `canImport(FoundationModels)` and
  `#available(macOS 26.0, *)`, so the package builds and tests on macOS 14 and
  later, where the model reports `unsupported_os`.

Core decides before it contacts the helper: a request with a fenced block (#281),
a tool, token probabilities or a seed, or one whose estimate does not fit the
context, goes to llama.cpp, and the helper sees nothing of it. A model that is
unavailable, a helper that is down or slow, or any helper error code also falls
back to llama.cpp. The availability probe that precedes each prompt carries no
text.

The tests run a fake model on real sockets and read the source for network and
Private Cloud Compute symbols. They do not run Apple's model. The live model was
checked by hand on the owner's Mac (#1070, results in the issue): it answered every
kind through this socket with the screen locked, and returned `context_exceeded` only
past 8,192 tokens on macOS 27.2.1, and core budgets the same 8,192 (`APPLE_CONTEXT_TOKENS`).
On macOS 26, whose context is 4,096 tokens, a prompt between the two passes core's
estimate and the helper answers `context_exceeded`, which falls back to llama.cpp.
