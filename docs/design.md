# Web design reference

The UI for `apps/web` follows the "Eido UI concept" design canvas:
https://claude.ai/code/artifact/7ea3f3d2-ffae-4035-a7e1-3345a19afde8

The canvas is the visual reference, not source code. Build the cards with shadcn/ui components from `@eido/ui`, and show only real data (see `.claude/rules/no-placeholders.md`). The sample text in the canvas is illustrative.

## Screens

The app is one page, `/`: a conversation with a question box. Everything else opens in it as a card, from a chip above the box, from the words that name it, from the Everything list (Cmd-K) or from a link (`/?open=<kind>`). `/unlock`, `/enroll`, `/recover` and `/forbidden` stay pages of their own.

| Card            | What it is                                                            |
| --------------- | --------------------------------------------------------------------- |
| `day`           | My day: needs you, the brief, today's calendar, what is due soon      |
| `waiting`       | Waiting for you: each approval, with exactly what it does             |
| `bills`         | Bills and dates                                                       |
| `replies`       | Replies you owe                                                       |
| `documents`     | Documents: find, add and remove                                       |
| `document`      | One document, opened at the part an answer used                       |
| `collections`   | Collections of documents                                              |
| `money`         | Money: transactions by account                                        |
| `done`          | What eido did, with undo and what did not run                         |
| `chats`         | Past chats: conversations, search in them, and Leanings               |
| `memories`      | What eido remembers of what you told it                               |
| `inbox`         | Clear the inbox: mail in groups, cleared with one approval            |
| `access`        | Who gets what                                                         |
| `routines`      | Routines: what eido does by itself, when, and what became of it       |
| `clean`         | Clean a text: private details out before it is shared, and back in    |
| `names`         | Hidden names: who stands behind a stand-in, and whose name shows      |
| `connections`   | Connections; opens the cards of the folders, messages, pass and drive |
| `folders`       | The folders eido reads; `folders-review` signs a change to them       |
| `messages`      | What texts still need, and who eido reads; `messages-review` signs it |
| `passwords`     | Move a written-down password to your own password manager             |
| `pass`, `drive` | Password manager and Proton Drive                                     |
| `you`           | You and your accounts, and Sign out                                   |
| `model`         | AI model: the local model, routes and provider keys                   |
| `devices`       | Passkeys and devices                                                  |
| `look`          | Look, alerts and shortcuts                                            |
| `health`        | Is eido healthy                                                       |
| `dev`           | Developer, only where the panel is turned on                          |
| `recovery`      | Recovery                                                              |

To add a card, add a row to `THINGS` in `apps/web/lib/things.ts` (its kind, title, icon, group, the phrases that open it and the parameters it takes) and how to fetch its component to `THING_CODE` in `apps/web/components/things/index.tsx`. The chat gives the component `params` and `size` (`card` or `full`) and does the rest: the frame, the title, loading its code, full size, folding, the address and the entry in Everything. Lay it out by the width of its container (`@container`), not of the screen, and open other cards with `useOpenThing` or a `thingHref` link.

## How cards behave

- A card opens after what is there and is scrolled to. The same thing opened before folds into one line that opens it again.
- The tab keeps which cards are open, by kind and parameters only, and a reload brings them back. Signing out clears them.
- Full size covers the chat with the same card, so what was typed in it stays. Back, Esc and the X close it.
- Single-key shortcuts act on one card: the full-size one, else the one touched or opened last. A key that decides something needs the focus in that card; only `j` and `k` do without it. A card that opens by itself, such as what waits after an answer, takes neither the focus nor the full size.
- A card that breaks says so in its own place. The chat and the other cards go on.
- An address from before the chat (`/queue`, `/settings/recovery` and the rest) redirects to its card. The table is `apps/web/lib/old-addresses.ts`.

## Approval queue behavior

- One row for each proposal, oldest first: what it is, who asked and when. A row opens in place, one at a time. Full size on a wide screen shows the list beside the open one.
- The open one shows a dashed line to where it goes, every field of the signed payload, its files and text, then the action named by its verb, Edit, Turn down and Skip. One person it goes to stands whole on the line and is not repeated in a row. Why it waits stands over the action: the gate's own note whole, with the sentence that warns marked, or what is so of every change of its kind. Who asked, a model's note, what it is based on, the history and the payload hash are folded under it.
- A change from a routine names it, from the gate's record, with a link to the routine and the date its last one went, or that the owner changed the routine since then. The rows, a review of several and "Needs you" name it too.
- A long text shows its first lines and a list of people its first five. What is folded is named again beside the button ("Not shown above: Message, 12 more lines"), and counted only there. A swipe right approves only once nothing is folded; a touch screen says once what a swipe does. A character nobody can see shows as a mark. Full size shows texts whole.
- Touch: drag the open one right past 110px to approve, left past 110px to turn down.
- After a decision its row stays, with a solid or a stopped line and what happened, and Undo when the gate has one. The next one opens.
- A kind of change gets a body of its own with one line in `BODIES` (`apps/web/components/queue-bodies.tsx`); any other kind shows all of its fields. `apps/web/test/queue-every-field.test.tsx` fails when a payload field does not reach the screen. A body that has to read more than the payload first, as clearing an inbox does for who the mail is from, says so with `useBodyLoaded`, and nothing can be approved until it has.
- Card content comes only from the signed payload. One thing is added beside it: the name Things has for a to-do the payload gives only by id, worded as not part of what is signed.
- A "Needs you" row on My day is one link, at least 44px tall, to its own approval (`/?open=waiting&intent=<id>`). Changes that did not go through share one row above them, which opens What eido did. The five oldest show; when more wait, a link under them says how many and opens Waiting for you. A routine with a step that did not run in its latest run has a row of its own above them, for a week, and one that Claude suggests has a row below. Each opens the routines there. A suggestion sends no alert and is not counted on the app's icon, so it also shows when core does not say how the routines ran. They are read apart from the approvals, which never wait for them.
- A routine's sentence names people. Under it stand the addresses and domains each name stands for, and its emails list everyone they go to, with nothing to open. A past run names its steps as they were when it ran.

## Tokens (dark theme)

| Role             | Value     |
| ---------------- | --------- |
| Background       | `#09090b` |
| Card surface     | `#121215` |
| Border           | `#27272a` |
| Row divider      | `#1f1f23` |
| Foreground       | `#fafafa` |
| Secondary text   | `#d4d4d8` |
| Muted text       | `#a1a1aa` |
| Overdue / danger | `#f87171` |

- Fonts: Geist (UI) and Geist Mono (identifiers, numbers), from Google Fonts.
- Radii: 16px cards, 12px icon buttons, fully rounded pills.
- Touch targets on phone are at least 44px.
- The primary call to action on My day is an inverted card (light background, dark text).

Where these overlap with the shadcn theme in `packages/ui/src/styles/globals.css`, set the theme variables to these values rather than hard-coding colors in components.
