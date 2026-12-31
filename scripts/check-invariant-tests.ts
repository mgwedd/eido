import { readdirSync, readFileSync } from "node:fs"
import { join, relative, sep } from "node:path"

export const REQUIRED_TESTS: [path: string, name: string][] = [
  [
    "packages/core/src/main.inference.test.ts",
    "invariant: a question that says a memory asks no outside AI",
  ],
  [
    "packages/core/src/ask/ask.memories.test.ts",
    "invariant: a message that saves something asks no AI outside eido",
  ],
  [
    "packages/core/src/main.ask.test.ts",
    "invariant: is said to be kept, with nothing quoted from a text that went meanwhile",
  ],
  [
    "packages/gate/src/internal/assistant/changes.test.ts",
    "invariant: never asks core what changed among the owner's memories",
  ],
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: approval replay and a second assertion are refused",
  ],
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: a nonce from another intent is refused",
  ],
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: a nonce the gate never issued is refused",
  ],
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: a nonce after it was used is refused",
  ],
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: a superseded nonce is refused",
  ],
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: approval is rejected with an alert when %s",
  ],
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: wrong origin or RP id is refused (%s)",
  ],
  [
    "packages/gate/src/internal/executor.test.ts",
    "invariant: executor refuses tampered approved payloads before transport",
  ],
  [
    "packages/gate/src/internal/egress.test.ts",
    "invariant: proxy refuses hosts, methods, and paths outside the pinned manifest",
  ],
  [
    "packages/gate/src/internal/intents.test.ts",
    "invariant: an edit that changes the tier is refused instead of replacing the approval card",
  ],
  [
    "packages/gate/src/internal/intents.test.ts",
    "invariant: a forbidden edit is refused and leaves the original pending",
  ],
  [
    "packages/gate/src/internal/connectors.test.ts",
    "invariant: manifest tool drift disables the connector until re-reviewed",
  ],
  [
    "packages/gate/src/internal/audit.test.ts",
    "invariant: tampering with an audit row breaks the chain",
  ],
  [
    "packages/gate/src/internal/audit.test.ts",
    "invariant: audit chain is append-only and verifies from sequence one",
  ],
  [
    "packages/gate/src/internal/vault/authorized-call.test.ts",
    "invariant: revoked grant disables and audits the connector without retry",
  ],
  // The promises no access setting can break (ADR 0023). First what decides, which the gate, core and
  // the screens share.
  [
    "packages/schemas/src/access/decide.test.ts",
    "invariant: a kind anyone can put themselves in only ever closes",
  ],
  [
    "packages/schemas/src/access/decide.test.ts",
    "invariant: never lets a step go without asking, and can hold one back",
  ],
  [
    "packages/schemas/src/access/decide.test.ts",
    "invariant: a layer nobody signed never lets more through",
  ],
  [
    "packages/schemas/src/access/decide.test.ts",
    "invariant: a second layer only ever takes access away",
  ],
  [
    "packages/schemas/src/access/decide.test.ts",
    "invariant: a topic too weak to open never lets more through than no topic",
  ],
  [
    "packages/schemas/src/access/decide.test.ts",
    "invariant: an edition that has shipped never changes",
  ],
  [
    "packages/schemas/src/access/decide.test.ts",
    "invariant: rules from an edition this eido does not have open nothing",
  ],
  [
    "packages/schemas/src/access/decide.test.ts",
    "invariant: each setting gives everyone at least what the one before gave",
  ],
  [
    "packages/schemas/src/access/decide.test.ts",
    "invariant: a change that opens anything anywhere is called wider",
  ],
  [
    "packages/schemas/src/access/groups.test.ts",
    "invariant: a layer nobody signed cannot put more people in a group",
  ],
  [
    "packages/schemas/src/access/groups.test.ts",
    "invariant: a topic nobody judged can only take away",
  ],
  [
    "packages/schemas/src/access/groups.test.ts",
    "invariant: opens nothing when eido cannot tell",
  ],
  [
    "packages/schemas/src/access/review.test.ts",
    "invariant: changes nothing for anyone when nothing is picked",
  ],
  [
    "packages/schemas/src/access/review.test.ts",
    "invariant: opens what was picked and nothing else",
  ],
  [
    "packages/schemas/src/access/mask.test.ts",
    "invariant: passwords and codes are hidden whatever the owner set",
  ],
  [
    "packages/schemas/src/access/view.test.ts",
    "invariant: never gives the text itself in place of a summary that is missing",
  ],
  [
    "packages/schemas/src/access/view.test.ts",
    "invariant: hides a code that only the subject calls one",
  ],
  [
    "packages/schemas/src/access/view.test.ts",
    "invariant: cutting a summary never leaves a code without the words that hide it",
  ],
  [
    "packages/schemas/src/access/view.test.ts",
    "invariant: everything others see, or that cannot be undone, is signed",
  ],
  [
    "packages/schemas/src/access/view.test.ts",
    "invariant: signs anything else whose material tried to give orders",
  ],
  [
    "packages/schemas/src/access/view.test.ts",
    "invariant: the assistant runs nothing unasked but to-dos and emails that pass the checks",
  ],
  // What core counts as written by the owner, since that can open an agent's reading.
  [
    "packages/core/src/access/senders.test.ts",
    "invariant: never makes its recipient someone the owner wrote to, known by %s",
  ],
  [
    "packages/core/src/access/senders.test.ts",
    "invariant: leaves unknown who was written to before the gate said which those are",
  ],
  [
    "packages/core/src/access/senders.test.ts",
    "invariant: leaves unknown who a mail went to that came in after the gate last said",
  ],
  [
    "packages/core/src/access/senders.test.ts",
    "invariant: could be any mail of that day when %s",
  ],
  // What a summary is written from.
  [
    "packages/core/src/access/look.test.ts",
    "invariant: takes out what is hidden from a reader before the model reads the item",
  ],
  [
    "packages/core/src/access/ahead.test.ts",
    "invariant: writes one summary for each set of kinds hidden from someone, and never one of them for another",
  ],
  // The owner's routines (ADR 0028)
  [
    "packages/core/src/routines/events.test.ts",
    "invariant: a routine starts only for a sender eido can vouch for",
  ],
  [
    "packages/core/src/routines/events.test.ts",
    "invariant: mail from anyone else, or while the routine is paused, starts none",
  ],
  [
    "packages/core/src/routines/events.test.ts",
    "invariant: old mail starts nothing",
  ],
  [
    "packages/core/src/routines/events.test.ts",
    "invariant: another mail with the same Message-ID does not hold a mail back",
  ],
  [
    "packages/core/src/routines/events.test.ts",
    "invariant: a bill counts only from the owner's files or a sender eido can vouch for",
  ],
  [
    "packages/core/src/routines/draft.test.ts",
    "invariant: a name that a mail gave itself says nothing",
  ],
  [
    "packages/core/src/connectors/mail/sender-vouched.test.ts",
    "invariant: nobody is vouched for",
  ],
  [
    "packages/core/src/routines/crash.test.ts",
    "invariant: a run cut off at any point happens once, and all of it",
  ],
  [
    "packages/core/src/routines/limit.test.ts",
    "invariant: mail that came while a routine had ended starts nothing when it goes on",
  ],
  [
    "packages/core/src/main.test.ts",
    "invariant: a step that goes wrong is logged by what kind of error it was, and never in its words",
  ],
  [
    "packages/core/src/main.test.ts",
    "invariant: a routine’s run saves and changes no memory, and what it made goes with the one it was written with",
  ],
  [
    "packages/core/src/routines/steps.test.ts",
    "invariant: no text creates, changes or starts a routine",
  ],
  [
    "packages/core/src/routines/steps.test.ts",
    "invariant: no password reaches the model or the answer",
  ],
  [
    "packages/core/src/routines/draft.test.ts",
    "invariant: people and dates come from the owner's sentence",
  ],
  [
    "packages/core/src/routines/draft.test.ts",
    "invariant: is not told by a stranger who takes the name, nor by a forged mail",
  ],
  [
    "packages/core/src/routines/try.test.ts",
    "invariant: a draft reads the owner's sentence and no mail",
  ],
  [
    "packages/core/src/routines/try.test.ts",
    "invariant: a try and a draft leave the database as it was, byte for byte",
  ],
  [
    "packages/core/src/ask/routine.test.ts",
    "invariant: is no card for the assistant role, and none for a secret",
  ],
  [
    "packages/gate/src/internal/assistant/look.test.ts",
    "invariant: drops what the model wrote when the owner hid more while it was writing",
  ],
  // The catch-up call: what is closed leaves no trace, and what is kept tells nothing.
  [
    "packages/gate/src/internal/assistant/changes.test.ts",
    "invariant: an area that is closed leaves no trace in an answer",
  ],
  [
    "packages/gate/src/internal/assistant/changes.test.ts",
    "invariant: one person who is closed leaves no trace, however many pages of theirs there are",
  ],
  [
    "packages/gate/src/internal/assistant/changes.test.ts",
    "invariant: an event or a to-do that is closed leaves no trace, gone or not",
  ],
  [
    "packages/gate/src/internal/assistant/changes.test.ts",
    "invariant: decides again after the texts, and keeps the place of an area closed meanwhile",
  ],
  [
    "packages/gate/src/internal/assistant/changes.test.ts",
    "invariant: drops what the model wrote when the owner hid more while it was writing",
  ],
  [
    "packages/gate/src/internal/assistant/changes.test.ts",
    "invariant: says nothing when a whole calendar is hidden, nor when one of its events goes",
  ],
  [
    "packages/gate/src/internal/assistant/changes.test.ts",
    "invariant: holds no bookmark, id or word of an item in the database or the log",
  ],
  // Then what the gate makes of it.
  [
    "packages/gate/src/internal/assistant/email.test.ts",
    "invariant: names every email that went without the owner's passkey",
  ],
  [
    "packages/gate/src/internal/access/layers.test.ts",
    "invariant: opening access takes the owner's passkey",
  ],
  [
    "packages/gate/src/internal/access/layers.test.ts",
    "invariant: closing never takes a passkey",
  ],
  [
    "packages/gate/src/internal/access/layers.test.ts",
    "invariant: a database changed behind the gate opens nothing",
  ],
  [
    "packages/gate/src/internal/access/routes.test.ts",
    "invariant: a session without the passkey opens nothing",
  ],
  [
    "packages/gate/src/internal/access/first-rules.test.ts",
    "invariant: the update never lets anyone do or see what the owner had refused",
  ],
  [
    "packages/gate/src/internal/access/migration.test.ts",
    "invariant: the update opens nothing for anyone",
  ],
  [
    "packages/gate/src/internal/access/carried.test.ts",
    "invariant: %s once the owner says so, without a passkey, and no tap takes it back",
  ],
  [
    "packages/gate/src/internal/access/carried.test.ts",
    "invariant: ends without a passkey once the owner closes the to-do line",
  ],
  [
    "packages/gate/src/internal/access/carried.test.ts",
    "invariant: ends once the owner signs rules, and not because they took nothing on offer",
  ],
  [
    "packages/gate/src/internal/access/upgrade.test.ts",
    "invariant: an update never changes what the owner's record vouches for",
  ],
  [
    "packages/gate/src/internal/narrower.test.ts",
    "invariant: what the owner closed on a setting stays closed",
  ],
  [
    "packages/gate/src/internal/policy.test.ts",
    "invariant: no setting lets a kind run unasked that KIND_ACCESS does not, at $name",
  ],
  [
    "packages/gate/src/internal/decisions/places.test.ts",
    "invariant: no topic, however drawn, lets a step do more than the same rules without it",
  ],
  [
    "packages/gate/src/internal/decisions/places.test.ts",
    "invariant: a tap is never enough for a kind that tells others or cannot be undone, for flagged material, or for a kind eido does not know",
  ],
  [
    "packages/gate/src/internal/decisions/run.test.ts",
    "invariant: a tap on record never lets a step run that takes the passkey, by its kind or by where it came from",
  ],
  [
    "packages/gate/src/internal/decisions/run.test.ts",
    "invariant: closing a line takes effect on something already waiting",
  ],
  [
    "packages/gate/src/internal/decisions/step-rules.test.ts",
    "invariant: never lets an email past the checks a name would not get it past",
  ],
  [
    "packages/gate/src/internal/assistant/promises.test.ts",
    "invariant: a password or a sign-in code never appears in any tool answer",
  ],
  [
    "packages/gate/src/internal/assistant/promises.test.ts",
    "invariant: nothing a topic guess says lets a step run unasked",
  ],
  [
    "packages/gate/src/internal/assistant/reach.test.ts",
    "invariant: no route of the owner's session is a method or a tool of the remote assistant",
  ],
  [
    "packages/gate/src/internal/assistant/reach.test.ts",
    "invariant: no route that changes something for the owner answers the data plane",
  ],
  [
    "packages/gate/src/internal/assistant/reach.test.ts",
    "invariant: no settings tool may be named after the rules, a passkey, an approval or the control of eido",
  ],
  [
    "packages/core/src/mcp/registry.test.ts",
    "invariant: refuses %s, which the owner alone may do",
  ],
  [
    "packages/core/src/mcp/server.test.ts",
    "invariant: never hands on a proposal to sign at %s, whatever a tool answers",
  ],
  [
    "packages/gate/src/internal/assistant/look.test.ts",
    "invariant: closes what core could not tell, and opens nothing for it",
  ],
  [
    "packages/gate/src/internal/assistant/look.test.ts",
    "invariant: a topic the model did not judge can close an item and never open one",
  ],
  [
    "packages/gate/src/internal/assistant/text.test.ts",
    "invariant: waits for the passkey under the widest rules there are",
  ],
  [
    "packages/gate/src/internal/assistant/text.test.ts",
    "invariant: says one and the same thing of every item no text can go to",
  ],
  [
    "packages/gate/src/internal/assistant/text.test.ts",
    "invariant: a core that lies about who it goes to gets no further than a person the rules let it text",
  ],
  [
    "packages/gate/src/internal/assistant/text.test.ts",
    "invariant: names nobody, no number and no words in any answer or log",
  ],
  [
    "packages/core/src/access/look.test.ts",
    "invariant: finds texts by someone's name only for who may see names",
  ],
  [
    "packages/core/src/access/texts.test.ts",
    "invariant: who a conversation is with, at every setting of the dial",
  ],
  [
    "packages/gate/src/internal/inference/outside.test.ts",
    "invariant: without a rule nothing reaches an outside AI",
  ],
  [
    "packages/gate/src/internal/inference/outside.test.ts",
    "invariant: never goes to an outside AI, whatever the rules open: %s",
  ],
  [
    "packages/gate/src/internal/inference/outside.test.ts",
    "invariant: a sensitive subject stays on the Mac under the default rules",
  ],
  [
    "packages/gate/src/internal/inference/outside.test.ts",
    "invariant: takes a text only under the choice of conversations in force",
  ],
  [
    "packages/core/src/main.access.test.ts",
    "invariant: sends an outside AI no text until a sync ran under the choice in force",
  ],
  [
    "packages/core/src/outside/outside.test.ts",
    "invariant: never a password or a code that only %s gives away",
  ],
  [
    "packages/core/src/outside/outside.test.ts",
    "invariant: nor one that an item this reader gets nothing of gives away",
  ],
  [
    "packages/core/src/outside/outside.test.ts",
    "invariant: never an item the rules close, by topic or because it is sensitive",
  ],
  [
    "packages/core/src/outside/outside.test.ts",
    "invariant: not because the model on the Mac is down",
  ],
  [
    "packages/core/src/outside/outside.test.ts",
    "invariant: gives an attachment no more than its mail",
  ],
  [
    "packages/core/src/outside/outside.test.ts",
    "invariant: gives no attachment of a mail whose title names a sensitive subject",
  ],
  [
    "packages/gate/src/internal/inference/outside.test.ts",
    "invariant: a place goes with the time, also from among an event's own words",
  ],
  [
    "packages/core/src/main.inference.test.ts",
    "invariant: a spoken question asks no outside AI",
  ],
  [
    "packages/gate/src/internal/inference/outside.test.ts",
    "invariant: is opened by who sent an item, never by who else is on it",
  ],
  [
    "packages/gate/src/internal/inference/finder.test.ts",
    "invariant: a password or a code never goes: %s",
  ],
  [
    "packages/gate/src/internal/inference/finder-before.test.ts",
    "invariant: masking never leaves readable what it hid before",
  ],
  [
    "packages/gate/src/internal/inference/finder-before.test.ts",
    "invariant: nor what the masking of #1489 hid, asked to hide %j",
  ],
  [
    "packages/gate/src/internal/phone-routes.test.ts",
    "invariant: approves none where there is %s",
  ],
  [
    "packages/gate/src/internal/phone-routes.test.ts",
    "invariant: a tap never approves a kind that tells others or cannot be undone, at any dial and under any line",
  ],
  [
    "packages/gate/src/internal/phone-routes.test.ts",
    "invariant: a tap never approves flagged material, but for a change to the owner's own to-dos",
  ],
  [
    "packages/gate/src/internal/intents.test.ts",
    "invariant: closing a line takes effect on something already waiting",
  ],
  // Who a stand-in stands for, and whose real name shows (ADR 0025).
  [
    "packages/schemas/src/access/people.test.ts",
    "invariant: one digit changed, or two neighbours swapped, is no stand-in",
  ],
  [
    "packages/schemas/src/access/people.test.ts",
    "invariant: a second layer only ever takes off the list",
  ],
  [
    "packages/schemas/src/access/decide.test.ts",
    "invariant: whatever the list was and becomes, opening is a name that shows and did not",
  ],
  [
    "packages/gate/src/internal/access/layers.test.ts",
    "invariant: whose real name shows is the owner's signature too",
  ],
  [
    "packages/gate/src/internal/stand-ins/store.test.ts",
    "invariant: one person has one stand-in",
  ],
  [
    "packages/gate/src/internal/stand-ins/store.test.ts",
    "invariant: only a stand-in that was given out finds anyone",
  ],
  [
    "packages/gate/src/internal/stand-ins/store.test.ts",
    "invariant: after starting over no earlier stand-in is anyone's",
  ],
  [
    "packages/gate/src/internal/stand-ins/routes.test.ts",
    "invariant: no audit row or control database row holds a person or a stand-in",
  ],
  [
    "packages/gate/src/internal/assistant/own.test.ts",
    "invariant: a guess reads back the same whether it is right or wrong",
  ],
  [
    "packages/gate/src/internal/assistant/own.test.ts",
    "invariant: names nobody while it is locked, once it is gone, and after starting over",
  ],
  [
    "packages/gate/src/internal/assistant/promises.test.ts",
    "invariant: a hidden person's name or address is in no tool answer",
  ],
  [
    "packages/core/src/access/sources.test.ts",
    "invariant: draws on nothing the reader wrote by stand-in, whatever is hidden",
  ],
  [
    "packages/gate/src/internal/assistant/stand-ins.test.ts",
    "invariant: does not end because the reader guessed right, and the owner is told",
  ],
  [
    "packages/core/src/access/look.test.ts",
    "invariant: finds a mail of a thread the reader began by what it wrote there, and by nothing else",
  ],
  [
    "packages/core/src/access/look.test.ts",
    "invariant: has nothing judged or written on account of a word that is hidden",
  ],
  // What was altered after it was approved takes a new signature (ADR 0024).
  [
    "packages/gate/src/internal/altered-approval.test.ts",
    "invariant: a tap never approves what was altered and put up again, nor an edit of it",
  ],
  // What a routine may do by itself (ADR 0028).
  [
    "packages/gate/src/internal/routines/table.test.ts",
    "invariant: a list changed behind the gate counts for nothing",
  ],
  [
    "packages/gate/src/internal/routines/run.test.ts",
    "invariant: core cannot change the owner's words of an email or to-do step",
  ],
  [
    "packages/gate/src/internal/routines/run.test.ts",
    "invariant: nothing a routine proposes by email ever runs unasked, under any access rules",
  ],
  [
    "packages/gate/src/internal/routines/run.test.ts",
    "invariant: a routine's email is handed to the gate as one that waits",
  ],
  [
    "packages/gate/src/internal/routines/run.test.ts",
    "invariant: approving one run's email approves no other run's",
  ],
  [
    "packages/gate/src/internal/routines/run.test.ts",
    "invariant: a data-plane call can neither store, change nor start a routine that is not in force",
  ],
  [
    "packages/gate/src/internal/routines/run.test.ts",
    "invariant: a step that was stored and never started runs only as its routine is now",
  ],
  [
    "packages/gate/src/internal/assistant/routines.test.ts",
    "invariant: a remote assistant's suggestion is never in force",
  ],
  // What a closing ends, and what no search, window or order may tell.
  [
    "packages/gate/src/internal/access/carried-every.test.ts",
    "invariant: ends what they let run once the owner closes anything about to-dos",
  ],
  [
    "packages/gate/src/internal/access/migration.test.ts",
    "invariant: %s stays off until the owner signs rules, and nothing but that brings it back",
  ],
  [
    "packages/gate/src/internal/access/layers.test.ts",
    "invariant: reads again what another process wrote, and what this one closed or rolled back",
  ],
  [
    "packages/gate/src/internal/assistant/look.test.ts",
    "invariant: a closed newer item changes nothing in the answer, at any limit (%j)",
  ],
  [
    "packages/gate/src/internal/assistant/look.test.ts",
    "invariant: checks what core found again, on what goes out",
  ],
  [
    "packages/core/src/access/look.test.ts",
    "invariant: a word that is hidden from the reader finds nothing",
  ],
  [
    "packages/core/src/access/look.test.ts",
    "invariant: whether an item is found never depends on what another item holds",
  ],
  [
    "packages/core/src/access/look.test.ts",
    "invariant: cuts nothing hidden in two, in a long text, a title or a payment",
  ],
  [
    "packages/core/src/access/sources.test.ts",
    "invariant: a guess at what is hidden",
  ],
  [
    "packages/core/src/access/sources.test.ts",
    "invariant: leaves out by its date only what the party is given the date of",
  ],
  [
    "packages/core/src/access/sources.test.ts",
    "invariant: hides in one text what another of that day says is a password",
  ],
  [
    "packages/core/src/access/sources.test.ts",
    "invariant: what an event or a to-do is kept in",
  ],
  [
    "packages/gate/src/internal/assistant/answers.test.ts",
    "invariant: goes by what an item is kept in: %s",
  ],
  [
    "packages/core/src/access/units.test.ts",
    "invariant: gives no password that only a text across midnight says is one",
  ],
  [
    "packages/core/src/assistant/replies.test.ts",
    "invariant: leaves no half of %s in a subject that is cut",
  ],
  [
    "packages/core/src/access/summary.test.ts",
    "invariant: keeps no sentence that repeats the item word for word",
  ],
  [
    "packages/core/src/access/units.test.ts",
    "invariant: is found or not whatever any other mail holds",
  ],
  [
    "packages/core/src/access/ahead.test.ts",
    "invariant: a summary of one item that the rules give to nobody any more",
  ],
  [
    "packages/gate/src/internal/assistant/tools.test.ts",
    "invariant: tells the day of no to-do whose dates are hidden, by a list or a window",
  ],
  [
    "packages/gate/src/internal/assistant/tools.test.ts",
    "invariant: finds the day of nothing by a shorter window where %s",
  ],
  [
    "packages/gate/src/internal/things/things-undo.test.ts",
    "invariant: a change that would replace the owner's words is not made while they cannot be kept",
  ],
  // Memories come from the owner alone, and go to nobody without a line for them (ADR 0027).
  [
    "packages/core/src/ask/ask.memories.test.ts",
    "invariant: in %s saves, changes and deletes no memory",
  ],
  [
    "packages/core/src/ask/ask.memories.test.ts",
    "invariant: %s gets no memory and saves none",
  ],
  [
    "packages/core/src/ask/ask.memories.test.ts",
    "invariant: what is only to be remembered is in no text for somebody else: %s",
  ],
  [
    "packages/gate/src/internal/assistant/look.test.ts",
    "invariant: gives nothing of the memories at any setting of the dial, until a line opens them",
  ],
  // What nobody can learn of the texts of a conversation or a person the owner closed.
  [
    "packages/gate/src/internal/assistant/look-core.test.ts",
    "invariant: changes nothing in the answer, at any limit and for any words (%s)",
  ],
  [
    "packages/gate/src/internal/assistant/look-core.test.ts",
    "invariant: opens a person's own conversation with their line, and no group they are in",
  ],
  [
    "packages/gate/src/internal/assistant/look-core.test.ts",
    "invariant: closes a group for someone who only reads along",
  ],
  [
    "packages/gate/src/internal/assistant/look-core.test.ts",
    "invariant: a hidden name or number is confirmed by no search (%i at a time)",
  ],
  [
    "packages/core/src/access/units.test.ts",
    "invariant: no line of a text reads as if somebody else had written it",
  ],
  [
    "packages/gate/src/internal/assistant/text.test.ts",
    "invariant: makes a proposal of its own for each item, so that none tells that two are with one person",
  ],
  [
    "packages/gate/src/internal/assistant/text.test.ts",
    "invariant: says of a text that did not go only that, and never why",
  ],
  // A closed conversation is given to nobody, also before core has removed it.
  [
    "packages/core/src/main.access.test.ts",
    "invariant: gives no text until a sync ran under the choice the gate says is in force",
  ],
  [
    "packages/core/src/access/texts.test.ts",
    "invariant: are given by no job, from the start or once that changed while core answered",
  ],
  [
    "packages/core/src/access/texts.test.ts",
    "invariant: are read by no question, and their answer is held back when that changed meanwhile",
  ],
  [
    "packages/core/src/connectors/messages/runtime.test.ts",
    "invariant: says which choice the texts are of only after a whole sync under it",
  ],
  [
    "packages/gate/src/internal/assistant/look.test.ts",
    "invariant: gives no text when the owner changed that while core answered",
  ],
  // Hearing the replies to one email the owner approved (ADR 0026).
  [
    "packages/schemas/src/access/decide.test.ts",
    "invariant: opens nothing outside it, nor for anyone else",
  ],
  [
    "packages/schemas/src/access/decide.test.ts",
    "invariant: does not outweigh a line that closes %s",
  ],
  [
    "packages/schemas/src/access/decide.test.ts",
    "invariant: is no part of any rules the owner can save",
  ],
  [
    "packages/schemas/src/access/view.test.ts",
    "invariant: hides a code that only the mail it answers asks for, and never shows that mail",
  ],
  [
    "packages/core/src/access/replies.test.ts",
    "invariant: a mail that only looks like an answer is said to be there and nothing of it",
  ],
  [
    "packages/core/src/access/replies.test.ts",
    "invariant: a code that only the question gives away reaches neither the model nor the gate",
  ],
  [
    "packages/gate/src/internal/assistant/email-replies.test.ts",
    "invariant: waits for the passkey where the email alone would go without asking",
  ],
  [
    "packages/gate/src/internal/assistant/email-replies.test.ts",
    "invariant: the replies are heard only as the owner approved",
  ],
  [
    "packages/gate/src/internal/assistant/email-replies.test.ts",
    "invariant: once the owner stops it, nothing more is given",
  ],
  [
    "packages/gate/src/internal/assistant/email-replies.test.ts",
    "invariant: a closer line of the owner's still closes a conversation",
  ],
  [
    "packages/gate/src/internal/assistant/email-replies.test.ts",
    "invariant: a reply is data, whatever it says",
  ],
  [
    "packages/gate/src/internal/assistant/email-replies.test.ts",
    "invariant: goes to nobody the first email did not go to",
  ],
  [
    "packages/gate/src/internal/assistant/listening.test.ts",
    "invariant: a stop that cannot be verified opens nothing",
  ],
  [
    "packages/gate/src/internal/assistant/listening.test.ts",
    "invariant: an email nobody signed opens nothing",
  ],
  [
    "packages/gate/src/internal/assistant/hidden.test.ts",
    "invariant: what is hidden of a reply changes no answer about it",
  ],
  [
    "packages/core/src/access/replies.test.ts",
    "invariant: says nothing of mail from someone who is closed, and gives its place to the others",
  ],
  [
    "packages/core/src/access/replies.test.ts",
    "invariant: a code that a question earlier in the thread gives away is hidden too",
  ],
  [
    "packages/gate/src/internal/control-approvals.test.ts",
    "invariant: a signed change is taken for five minutes after it was prepared ($name)",
  ],
  [
    "packages/gate/src/internal/control-approvals.test.ts",
    "invariant: closing a setting ends a change prepared before it ($name)",
  ],
  [
    "packages/gate/src/internal/connector-secrets.test.ts",
    "invariant: every way to connect %s has to be asked for again",
  ],
  [
    "packages/gate/src/internal/inference/vendor-key.test.ts",
    "invariant: removing a key ends a set that was signed before it",
  ],
  [
    "packages/gate/src/internal/sessions.test.ts",
    "invariant: a web session runs as long as the key that opened it is enrolled",
  ],
  [
    "packages/core/src/api/caller-role.test.ts",
    "invariant: refuses every request of a session that has ended, reads included",
  ],
  [
    "packages/core/src/api/caller-role.test.ts",
    "invariant: lets nobody in on a session while the gate cannot be asked about %s",
  ],
  [
    "packages/core/src/api/caller-role.test.ts",
    "invariant: without a role key the gate's session is the only way in",
  ],
  [
    "packages/core/src/api/caller-role.test.ts",
    "invariant: asks the gate again within seconds, so a removed device is noticed",
  ],
  [
    "packages/core/src/planes/planes.test.ts",
    "invariant: a device the owner removes loses core within seconds, and the others keep it",
  ],
  [
    "packages/core/src/api/ask-route.test.ts",
    "invariant: nothing more of an answer is sent once the session has ended",
  ],
  [
    "apps/web/test/proxy.test.ts",
    "invariant: sends a device whose session has ended to /unlock",
  ],
]

// The portable Wave 1 isolation tests (#56): the data plane's environment and config, the
// data-plane listener's 404s, and the parse child's network and environment fences. The fourth
// group, the dependency boundary, is the //#check:deps and //#check:deps-fixture tasks.
export const ISOLATION_TESTS: [path: string, name: string][] = [
  [
    "packages/core/src/planes/planes.test.ts",
    "isolation: the data plane gets only its allowlisted variables and no control DB path",
  ],
  [
    "packages/core/src/planes/planes.test.ts",
    "isolation: the long-lived data plane runs without the variables its parent held",
  ],
  [
    "packages/core/src/planes/planes.test.ts",
    "isolation: the data-plane source has no handle to, or path for, the gate's control DB",
  ],
  [
    "packages/gate/src/internal/api.test.ts",
    "isolation: every write-ish or control route answers 404 and leaves the control database unchanged",
  ],
  [
    "packages/core/src/parsers/parse-document.test.ts",
    "isolation: the parse child cannot open a network connection or resolve a name",
  ],
  [
    "packages/core/src/parsers/parse-document.test.ts",
    "isolation: the parse child starts with no credential, proxy or token variable, even when the parent has them",
  ],
  [
    "packages/core/src/parsers/no-network.test.ts",
    "isolation: the preload blocks %s",
  ],
]

/** Returns "path: name" for every required test whose name is not quoted in its source file. */
export function findMissingTests(
  required: [path: string, name: string][],
  read: (path: string) => string
): string[] {
  const missing: string[] = []
  for (const [path, requiredName] of required) {
    if (!read(path).includes(`"${requiredName}"`)) {
      missing.push(`${path}: ${requiredName}`)
    }
  }
  return missing
}

const GATE = "packages/gate/src/internal"

/** What makes the old tables and seals them, and reads nothing from them. */
const KEEPS_OLD_TABLES: readonly string[] = [
  `${GATE}/control-db.ts`,
  `${GATE}/control-checkpoint.ts`,
]

/**
 * The settings that decided access before the access rules did (ADR 0023), by every name code could
 * reach them under. `first-rules.ts` turns them into rules, and nothing else may go by them.
 */
const REPLACED: readonly { what: string; pattern: RegExp; gate?: true }[] = [
  {
    what: "a table the access rules replaced",
    pattern:
      /\bapproved_(?:policy|assistant_access)\b|["'`]assistant-access["'`]/,
  },
  {
    what: "the assistant's old tool table or email rules",
    pattern: /\b(?:validate)?GateAssistant(?:Access(?!\w)|EmailRules)/,
  },
  {
    what: "the old settings through the code that derives the first rules",
    pattern: /\bfrom\s+["'][^"']*\/(?:old-settings|first-rules)["']/,
  },
  {
    // A connector's manifest still says which operations are forbidden. That is no access setting.
    what: "a tier in place of the access rules",
    pattern: /\bdefaultTier\b(?!\s*[!=]==\s*"forbidden")/,
    gate: true,
  },
]

/**
 * Whether anything could let a step or an answer go without asking the access rules: code outside
 * the gate's `access/` that reads the settings from before them. `files` is each source file's path,
 * with `/`, and its text.
 */
export function findWaysAround(
  files: readonly (readonly [path: string, text: string])[]
): string[] {
  return files.flatMap(([path, text]) =>
    path.startsWith(`${GATE}/access/`) ||
    /\.test(?:-support)?\.tsx?$|\/test-fixtures\.ts$/.test(path) ||
    KEEPS_OLD_TABLES.includes(path)
      ? []
      : REPLACED.filter(
          ({ pattern, gate }) =>
            pattern.test(text) &&
            (gate !== true || path.startsWith("packages/gate/"))
        ).map(({ what }) => `${path} reads ${what}`)
  )
}

/** Each tool in the catalogue that does not say which part of the owner's life it is about. */
export function findToolsWithoutArea(source: string): string[] {
  const start = source.indexOf("export const ASSISTANT_TOOLS")
  if (start < 0) return ["there is no ASSISTANT_TOOLS"]
  const tools = source
    .slice(start)
    .split(/^ {2}\{$/m)
    .slice(1)
  if (tools.length === 0) return ["ASSISTANT_TOOLS lists no tool"]
  return tools.flatMap((tool) =>
    /^ {4}areas: (?:"status"|LOOK_AREAS|ACCESS_AREAS|\[")/m.test(tool)
      ? []
      : [`${/^ {4}name: "([^"]+)"/m.exec(tool)?.[1] ?? "a tool"} has no area`]
  )
}

/** Where eido runs. `packages/schemas` only says what the old settings looked like. */
const CAN_READ_SETTINGS = [
  "packages/gate/src",
  "packages/core/src",
  "packages/ui/src",
  "apps/web/app",
  "apps/web/components",
  "apps/web/lib",
  "infra",
]

function sources(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter(
      (name) =>
        /\.tsx?$/.test(name) &&
        !/(?:^|[\\/])(?:node_modules|\.next[^\\/]*|dist|coverage|test)[\\/]/.test(
          name
        )
    )
    .map((name) => {
      const path = join(dir, name)
      return [
        relative(".", path).split(sep).join("/"),
        readFileSync(path, "utf8"),
      ]
    })
}

function main(): void {
  const around = [
    ...CAN_READ_SETTINGS.flatMap((dir) => findWaysAround(sources(dir))),
    ...findToolsWithoutArea(readFileSync(`${GATE}/assistant/tools.ts`, "utf8")),
  ]
  if (around.length > 0) {
    console.error(
      "FAIL: something goes around the access rules (ADR 0023):\n" +
        around.map((problem) => `  - ${problem}`).join("\n")
    )
    process.exit(1)
  }
  const required = [...REQUIRED_TESTS, ...ISOLATION_TESTS]
  const missing = findMissingTests(required, (path) =>
    readFileSync(path, "utf8")
  )
  if (missing.length > 0) {
    console.error(
      "FAIL: required named invariant or isolation tests are missing or renamed:\n" +
        missing.map((name) => `  - ${name}`).join("\n")
    )
    process.exit(1)
  }
  console.log(
    `ok: found all ${String(REQUIRED_TESTS.length)} named invariant tests and ${String(ISOLATION_TESTS.length)} isolation tests`
  )
}

if (import.meta.main) main()
