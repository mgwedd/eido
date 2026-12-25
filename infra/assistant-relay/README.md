# The eido relay

Lets Claude reach eido as a custom connector, through the same connector as Things (#1186, [ADR 0018](../../docs/adr/0018-remote-assistant-connector.md)). eido is one upstream of this Mac's relay gateway, a [mac-mcp-relay](https://github.com/mgwedd/mac-mcp-relay) instance (named `mac`) that also serves Things. The gateway gives each upstream its own agent token, queue and OAuth scope, and Claude sees eido's tools as `eido__*`. The scripts here run mac-mcp-relay's with eido's settings. The gate dials out to the gateway on 127.0.0.1; nothing new listens on the gate.

What Claude gets and may do are your access rules, on one page in eido: Settings, "Who gets what" ([ADR 0023](../../docs/adr/0023-access-rules.md)). See [What Claude can use](#what-claude-can-use).

## Setup

1. Clone mac-mcp-relay next to the eido checkout, for example to `~/dev/mac-mcp-relay` beside `~/dev/eido`, set up Tailscale as its `docs/setup.md` says, and install the gateway as its `docs/moving-over.md` says (step 2).
2. In `stack.env`, set:

   ```
   EIDO_ASSISTANT_RELAY_URL=http://127.0.0.1:23917
   ```

   `23917` is the gateway's agent port. Choose what Claude gets on the phone, in Settings, "Who gets what". Until you save rules there, Claude reads your to-dos and calendar with numbers, contact details and sensitive subjects hidden, every change it asks for waits for you, and mail, texts, money and documents are closed. `EIDO_ASSISTANT_SURFACES` is an optional ceiling on the Mac; leave it unset to let the rules decide. With the login stack, restart it. In split mode, pf must also let the gate reach that port: run `host plane plan` again and apply the script ([plane-split.md](../plane-split.md#update), "Update"), which restarts the gate.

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

When your rules open or close a tool, you turn a connector on or off, or the gate restarts, the gate tells the gateway within a poll (25 seconds) that its tool list changed, and the gateway passes that on to Claude.

## What Claude can use

A tool is offered while your rules let Claude do something with it, its connector is on, and `EIDO_ASSISTANT_SURFACES`, when set, holds its surface. A tool that is not offered answers like one that does not exist. A tool you had switched off before there were access rules stays off until you save rules.

| Tool                                                               | Surface         | Offered when                                                                                | What it returns                                                                                                                                                             |
| ------------------------------------------------------------------ | --------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `approvals_waiting`                                                | `status`        | always                                                                                      | how many changes wait, by kind, in the areas open to Claude; of texts, only its own                                                                                         |
| `connector_health`                                                 | `status`        | always                                                                                      | each connector: on or off, its health, a reason in one word, and when eido last read it; how many changes wait in the areas open to Claude; when eido was last away and why |
| `proposal_status`                                                  | `proposals`     | always                                                                                      | what became of Claude's own proposals; never why an email waits, or why a text did not go                                                                                   |
| `things_list`, `things_due`                                        | `things`        | to-dos open to a count                                                                      | to-dos of one list, or due soon                                                                                                                                             |
| `things_todo`                                                      | `things`        | to-dos open to "who and when"                                                               | one to-do; its notes only at "every word", at most 4,000 characters                                                                                                         |
| `things_projects`                                                  | `things`        | to-dos open to "who and when", or Claude may change them                                    | open projects, without notes                                                                                                                                                |
| `things_areas_tags`                                                | `things`        | to-dos open to "what it's about"                                                            | the names of areas and tags                                                                                                                                                 |
| `reminders_list`                                                   | `reminders`     | to-dos open to a count, or Claude may change them                                           | open reminders and the names of their lists, without notes                                                                                                                  |
| `calendar_busy`                                                    | `calendar_busy` | calendar open to "who and when", and places and dates not hidden                            | when you are busy, merged, and nothing else                                                                                                                                 |
| `calendar_events`                                                  | `calendar`      | calendar open to a count                                                                    | events of up to 14 days, without notes or guests                                                                                                                            |
| `calendar_list`                                                    | `calendar`      | calendar open to "who and when", or Claude may change it                                    | the calendars, and which can be written to                                                                                                                                  |
| `look`                                                             | `look`          | email, texts, money or documents open to a count                                            | the newest items of one area, perhaps about something: a count, who and when, the subject, a summary or every word                                                          |
| `changes_since`                                                    | none of its own | you have saved rules, and `look` or a list of to-dos, reminders or events gives anything    | what changed since its last call, each item once, in the shape of the tool for it, and a bookmark                                                                           |
| `ask_local`                                                        | `answers`       | you have saved rules, and email, texts, documents, calendar or to-dos are open to a summary | an answer the local model wrote from what is open to Claude; never the items themselves, and never from money                                                               |
| `reply_tracking`                                                   | `replies`       | email open as a whole                                                                       | how many replies you owe and wait for, the oldest age of each unless you hide dates, and the oldest threads by name and subject                                             |
| `propose_things_*`, `propose_reminder*`, `propose_calendar_event*` | `proposals`     | Claude may act in to-dos, or in the calendar                                                | the proposal's id, and whether it waits or ran                                                                                                                              |
| `propose_email`                                                    | `email`         | Claude may act in email, and Gmail or Proton Mail can send                                  | the same, for a new plain-text email, or an answer in a conversation Claude hears                                                                                           |
| `propose_text`                                                     | `texts`         | Claude may act in someone's texts, and Messages is on                                       | the same, for a text to the one person an item of `look` is with. Every text waits for your passkey                                                                         |
| `email_replies`                                                    | `email`         | with `propose_email`, and while anything is heard                                           | what came back to an email you approved together with hearing the replies: a count, who and when, the subject, a summary or every word, as you chose on its card            |
| `propose_group`                                                    | none of its own | one of the tools that propose is                                                            | the answer of each of up to 10 proposals, made one by one as if each had come by itself                                                                                     |

For every item in an answer:

- Your rules decide for that one item. An item closed to Claude is left out, and nothing says so. One open only to a count is counted.
- What you hide reads `[hidden]`. Passwords and sign-in codes are always hidden, as far as eido finds them.
- An item on a sensitive subject, while you hide those, says only that something private is there. For an event it also gives the time, unless you hide places and dates. The model on the Mac judges mail, texts, money and documents. For to-dos and the calendar only a fixed list of words counts.
- A person or a company in your rules counts for email and texts only. Nothing else says who it is from.
- A text item says who it is with by the name in your contacts, or by the number or address where there is none. Hiding names hides these names and a group's title; hiding contact details hides the numbers and addresses. Searching for someone's name finds their texts, unless names are hidden.
- A text to one person has an `id` where Claude may propose an answer. `propose_text` takes that id and the words, never a number, an address or a name. The same words for another item are another proposal. Words you turned down or changed for an item are refused for that item for a day.
- Claude gets no text from the moment you close or open a conversation until eido has synced Messages again. eido syncs at once, so that is seconds, but longer while Messages cannot be read.
- Where you hide dates, or give only a count, asking for fewer days makes no difference, and the lists Today and Upcoming leave those to-dos out.
- `look` finds an item by the words Claude is given of it, and never by one that is hidden from it. It goes through the newest 300 items of an area at most, and fills up its answer when it leaves one out, so nothing says that it did. It says `summaryNotReady` while the model on the Mac is still writing one.
- `changes_since` names an item by a `ref` that says nothing else, and says `gone` only of one it gave before. What your rules close is left out without a word: no count, no gap and no mention of the source it came from.
- `ask_local` answers with one fixed text when it finds nothing, or when the answer is over 4 KiB, quotes an address or a mail, repeats its sources word for word, or used something that is not open to Claude. An answer is no longer than the shortest summary Claude may have of anything it drew on.

`email_replies` gives only replies in the conversation of that email, from people it went to, for 30 days or until you stop it ([ADR 0026](../../docs/adr/0026-hearing-replies.md)). Of anything else that may be an answer it says at most that there is some. Somebody else wrote the replies, so each one is marked as untrusted, and an answer to one is a new proposal like any other. Settings, "Who gets what" lists what is heard, with a Stop for each.

A proposal is refused, waits for you, or runs, as your rules say. Claude cannot replace a title, notes or a place it was not shown whole. Which changes take a tap and which your passkey is in [behavior.md](../../docs/reference/behavior.md#approvals-taps-and-passkeys).

Limits: 60 calls a minute in all; in an hour, 60 of `look`, 60 of `changes_since`, 60 of `email_replies`, 20 of `ask_local`, 10 of `propose_email` and 10 of `propose_text`. At most 10 emails and 10 texts that Claude proposed wait for you at once. `look` gives at most 20 items, 8,000 characters each, and `changes_since` 50. A call with arguments that are wrong counts too. A group counts as the calls in it, and none of them runs when they do not all fit. There is no limit on how many to-dos may change in an hour; after a hundred in ten minutes you get one alert, which opens that run in "What eido did", where you can undo it all or stop it.

Whatever eido will not do gets one answer, the same for every reason, a group or a closed conversation among them: "eido cannot do this for you. Do not try it another way: ask the owner." The reason is in "What eido did". Only the limits above say which one was reached.

Claude's provider sees what these tools return, and what it has seen cannot be taken back.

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
