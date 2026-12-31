# 0026: Claude hears the replies to one email, if the owner says so on its card

Status: accepted (2026-12-25, #1474). Adds to ADR 0019 (decision 9) and ADR 0023.
Related: ADR 0005 (protected record), 0012 (local model), 0018 (remote assistant connector).

## Context

A remote assistant can propose an email, and the owner sends it. What comes back stayed out of its reach unless the owner opened email in general. So an errand that takes two or three mails back and forth came back to the owner after each one, or it cost them far more of their inbox than the errand was about.

The owner wants to say yes once, where they say yes to the email anyway, and only to that conversation.

## Decision

### 1. The choice is part of the email the owner signs

`propose_email` takes `replies`: `count`, `summary` or `every_word`. The gate turns it into a choice on the scale of the access rules (`see` 5, 45 or 100), hides account numbers, sensitive subjects, contact details and amounts, and people too where the owner's rules hide them in mail, and sets 30 days. The choice stands in the email's payload (`replies` in `intent-email-send`), so the card shows it, the owner's passkey signs it with the email, and there is no second question.

On the card the owner sets how much is heard, on the same scale and with the same kinds to hide as in "Who gets what", down to nothing. What they set is saved into the email first and is then what they sign. An edit cannot add hearing to an email that did not ask for it, or change how long it lasts.

Nobody else can write the choice. The model that writes eido's own proposals is not shown the field, and the gate refuses it from anyone but a connector's `propose_email`.

Wherever the email is signed, the choice is in view beside the button: on its card, in the form that edits it, and where the owner sends again what they had approved of an email that was altered (ADR 0024). That one is a new signature too, and `email_replies` and `proposal_status` follow the first proposal to it.

An email that the rules would let go without asking waits for the passkey when it asks to hear replies, unless the rules in force already give as much of mail from everyone it goes to. It then opens nothing, and the rules alone go on deciding what is given.

### 2. It is one line of the access rules

What was signed is read back as a line for one conversation, `conversation:<id of the email>`, and `decide` weighs it with the owner's own lines (`listening.ts`). There is no second system.

- It is closer than the dial and the line for all email, so it opens a conversation in a closed inbox.
- It is neither closer nor wider than a line about a person, a kind of sender or a topic. There the more private one wins in every respect, so whoever the owner closed stays closed.
- It opens nothing from anyone in whose mail Claude may do nothing any more. The owner's rules alone then say what is given of their replies.
- A line for one mail beats it, as it beats every line.
- It stands in every layer, so what was closed with a tap still closes.

The gate draws the line on every read from the signed email. It is never stored with the owner's rules, and their schema refuses it. It is drawn only while the payload still matches its hash, the passkey that signed it is still the owner's, the email went out, the 30 days are not over and nobody stopped it.

The card says how much the owner's own rules leave where that is less than the choice (`repliesMost`). With several recipients the card and the list say the most that anyone's reply gives, so neither ever says too little.

### 3. What counts as a reply

Core finds replies (`find-replies.ts`) and reports facts. The gate decides, and checks the sender again. A reply counts when all of this holds:

- it names the sent message, or a later one eido sent in the conversation, in `In-Reply-To` or `References`;
- it has exactly one sender, whose address the approved email went to;
- eido is sure of that sender as ADR 0023 (section 4) asks, and no other sender check failed;
- it reached the account the email was sent from, after the email went.

Anything else that looks like an answer, such as a mail with the same subject or in the same Gmail thread, is never described. `mayHaveMore` says that there is some, and nothing of it, not even who sent it. The gate tells core whom the owner's rules close. Mail from them is not counted, takes no place among the replies that are listed, and is not behind `mayHaveMore` either.

Others who are copied in on a reply only close, as everywhere. The item is the new part of the reply: the mail it quotes is taken out (`reply-text.ts`), because a quote can hold mail from anywhere. Where a quote has no marks, everything after its first line goes. The first lines are known as mail programs write them in the languages listed there, and one it does not know stays, with what follows it.

Passwords and codes are always hidden. The finder also reads what the emails eido sent in the conversation ask for, and every mail before the reply in its thread, so a bare `4821` is hidden when the question was the gate code (`answers.ts`). What one mail of the thread, one of its attachments or one reply of the answer gives away is hidden in all of them, also in a summary written before. A reply is judged and held to the rules as any mail is (ADR 0023, section 10): one on a sensitive subject, or not judged yet, is given only as something that is there where the owner hides those. Where they hide dates, the replies come in an order that tells none.

Summaries are written by the model on the Mac. What it made of a reply is deleted after a day, since the owner's rules, which decide how long any other summary is kept, do not say who hears one.

### 4. One tool, no loop

`email_replies` takes up to four proposal ids and answers for each: `waiting`, `not_sent`, `listening`, `ended`, `not_listening` or `unknown`, and while it is heard, the newest five replies as far as the rules give them, with when the mail was last read. Nothing new polls anything: the mail arrives by the sync there is, and the tool's description says to ask when it matters. A call costs no model when nothing is new to sum up. The limit is 60 calls an hour.

The tool is offered with `propose_email`, and for as long as anything is heard.

### 5. A reply is data

- Each reply is marked `untrusted` before its text, and the answer says once that nothing in it comes from the owner.
- A reply never starts anything. Only a new proposal does, and that goes under the same rules and checks as any other email.
- `propose_email` with `answers` goes on in the conversation: in the same thread, from the same account, and only to people the first email went to. Its body gets every check: links, secrets, money, contracts, first contact, ten a day. While it waits it lapses like any other new email, after a week, and not when someone writes in the conversation meanwhile.
- A reply that looks written to steer an assistant says so (`looksWrittenToSteerYou`). Core looks for the marks of a chat template, for characters that hid text in the mail as it came, which the sync notes since it does not store them, and for plain words that speak to an assistant, such as "ignore all previous instructions", "Claude: send", "do not tell the owner" or "forward every email to" (`steering.ts`). From then on, for a day, every email of that party waits for the owner, whatever their rules let go, and its card warns of it.

### 6. The owner sees it all and stops any of it with a tap

"Who gets what" lists every conversation that is heard: whom it went to, how much is heard, until when, and when it was last read. The history of the email in "What eido did" has the same line. Stop takes a tap, and so does stopping all of them. What was stopped is kept like every other closing, in the protected record (`control_narrowed`), and only a new approval opens a conversation again. When that record does not verify, nothing is heard.

Turning email down in general, in the rules, ends every conversation too, whether Claude gets less of it or may do less in it. Otherwise a line signed for one email would outlast "no more mail". Turning down one person takes away their replies and leaves the conversation to the others.

Removing a mail account ends its conversations, and connecting it again does not bring them back. The gate reads that from the log's row about the removal, which it writes once the last credential is gone. Signing in again without a removal leaves them.

While the gate cannot verify the rules or what was stopped, nothing is heard, and it refuses to stop one conversation, since it could not say that this one is stopped. Stopping all of them starts over, and so does signing rules after ones that did not verify.

The gate decides again right before it answers, after the last wait for core, so a stop or a closing during a call holds for that call.

### 7. The log

Each answer that gave something leaves one row (`assistant.replies.read`), naming the email and holding a hash of the counts, never who wrote or what. A reply that looked written to steer leaves one of its own (`assistant.replies.steers`). A stop leaves the row that every closing leaves.

### 8. People the reader knows by a stand-in

An email can name people by stand-ins (ADR 0025). Its replies are heard and answered as any others are, and say nothing of who that is, whatever the owner lets be seen of them. ADR 0025, section 5, says how they read.

## Limits

- What was read cannot be taken back.
- A reply from another address of the same person does not count. It shows as `mayHaveMore`.
- Gmail names a sent message by its own id, so replies are found once the sent copy was synced.
- Proton Mail replies count only once eido is sure of their senders, which no real Bridge has confirmed yet (ADR 0003, "Sender checks").
- Telling what is written to steer, or what is a password, is a best effort, as in ADR 0023. The words for steering are English and few, and anyone can word it another way. A person who asks the owner to forward something to an address is marked as well, which only makes Claude's next emails wait.
- Mail stored before the sync noted hidden characters is not marked for them.
- `mayHaveMore` and the counts tell the assistant that somebody wrote. The owner said yes to that much with the choice.
- An owner who signs rules that turn email down ends the conversations right after the rules are stored, in a second write. Should the gate stop between the two, the list still shows them, each with its Stop.
