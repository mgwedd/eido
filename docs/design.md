# Web design reference

The UI for `apps/web` follows the "Eido UI concept" design canvas:
https://claude.ai/code/artifact/7ea3f3d2-ffae-4035-a7e1-3345a19afde8

The canvas is the visual reference, not source code. Build the pages with shadcn/ui components from `@eido/ui`, and show only real data (see `.claude/rules/no-placeholders.md`). The sample text in the canvas is illustrative.

## Screens

| Screen                                       | Issue    |
| -------------------------------------------- | -------- |
| App shell, navigation, installable           | #31      |
| Today (needs you, brief, due soon)           | #34, #54 |
| Approval queue (phone swipe, desktop review) | #33      |
| Ask                                          | #35      |
| Activity                                     | #36      |

Phone navigation is a four-item bottom bar: Today, Queue (with count), Ledger, Activity.

## Approval queue behavior

- One row for each proposal, oldest first: what it is, who asked and when. A row opens in place, one at a time. Full size on a wide screen shows the list beside the open one.
- The open one shows a dashed line to where it goes, every field of the signed payload, its files and text, then the action named by its verb, Edit, Turn down and Skip. Who asked, why it waits, what it is based on, the history and the payload hash are folded under it.
- A long text shows its first lines and a list of people its first five. What is folded is named again beside the button ("Not shown above: Message, 12 more lines"). Full size shows texts whole.
- Touch: drag the open one right past 110px to approve, left past 110px to turn down.
- After a decision its row stays, with a solid or a stopped line and what happened, and Undo when the gate has one. The next one opens.
- A kind of change gets a body of its own with one line in `BODIES` (`apps/web/components/queue-bodies.tsx`); any other kind shows all of its fields. `apps/web/test/queue-every-field.test.tsx` fails when a payload field does not reach the screen.
- Card content comes only from the signed payload. One thing is added beside it: the name Things has for a to-do the payload gives only by id, worded as not part of what is signed.
- A "Needs you" row on Today is one link, at least 44px tall, to its own card (`/queue?intent=<id>`). Changes that did not go through share one row above them, which opens Did not run on Activity. The card shows the five oldest; when more wait, a link under them says how many and opens the queue.

## Tokens (dark theme)

| Role             | Value     |
| ---------------- | --------- |
| Background       | `#09090b` |
| Nav bar          | `#0f0f12` |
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
- The primary call to action on Today is an inverted card (light background, dark text).

Where these overlap with the shadcn theme in `packages/ui/src/styles/globals.css`, set the theme variables to these values rather than hard-coding colors in components.
