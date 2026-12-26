# 0025: A hidden person has a steady stand-in

Status: accepted (#1475). Amends ADR 0018, 0023 and 0024. Related: ADR 0003, 0005, 0007, 0026.

## Context

When an access rule hides people from a remote assistant, every name reads `[hidden]` (ADR 0023, section 10). That is private, and it is often useless. The assistant cannot tell two people apart, or see that a mail and a text are about the same one. It cannot propose "answer them on Friday" without asking the owner who that is, and the owner then types the name that was meant to stay hidden.

## Decision

### 1. What the reader sees

Where a hidden person's name stood, the reader gets a stand-in such as `[Person KQR26]`. A reader here is a remote assistant. An AI model that eido itself asks gets other stand-ins, made anew for each question and put back in its answer on the Mac (ADR 0012).

- **The letters** say whose stand-in it is. Each reader outside the Mac has three of its own, at least two of them different from any other reader's.
- **The number** is the person's place in that reader's table and a check digit after it. One digit changed, or two swapped, is no stand-in at all, so a slip never names somebody else.
- **One person has one stand-in**, in every area and in every conversation, until the owner starts over.
- **A person is an address**: a mail address, or what a text conversation knows them by, compared as the access rules compare one. Someone with no address, such as a shop on a card statement, is known by their name. Two addresses are two people, whatever they call themselves. Joining them by name would let anyone take another's place by using their name.
- A piece of text gets a stand-in only when it names one person on the item for sure. A first name that two of them share stays `[hidden]`.
- Nobody is given one before something that names them is shown. The next number would tell how many people were on what the reader did not get.

### 2. The gate alone knows who is who

`packages/gate/src/internal/stand-ins/store.ts` keeps the table in a file of its own, `eido-stand-ins.db`.

- Each row is sealed with AES-256-GCM, with a key from the gate vault, and bound to its reader, letters and number. A row that was moved or changed stands for nobody.
- A person is found by a keyed hash of their address, so the file does not say who is in it without the key.
- The key is read from the vault once and kept while the gate runs. So the table is out of reach only from a start of the gate until the keychain is first open.
- No log line, error or audit row holds anyone from it, and neither does any answer to core, the relay or the reader. Two routes of the owner's own session show the table, on the phone listener only.
- The control database holds the proposals with the real people in them, as the owner signs them, where in a text eido put a name, and whom eido filled in. So it says who was named by a stand-in. It holds no stand-in, and what tells two such proposals apart there is a hash made with a key from the same vault.
- No backup copies the table, as an earlier one would say who a stand-in was after the owner has started over. What a reader wrote is sealed in the same file and stays there after that, stand-ins and all, for the newest 2,000 proposals (section 5). Those stand-ins are nobody's by then.
- A name is kept as one plain line of at most 60 characters, and not at all when it holds an address, a link or brackets. The first one stays, so nobody can change later what the owner reads. One that somebody else gave them makes room, once, for the one they call themselves in a mail that eido is sure they sent.

### 3. The reader can use one

A stand-in can be written in a proposal: as the recipient of an email, or in any text. The gate puts the address or the name in, so what is stored, shown on the card and signed holds the real person. Such a proposal always waits for the owner, whatever the rules say, because the reader did not know whom it was about. The card names whom eido filled in, each with their address, as one of its warnings. That sentence is written for each card and goes nowhere else (`packages/gate/src/internal/stand-ins/card-note.ts`). Core's list of what waits leaves out every note on such a proposal.

It waits as well where the owner's rules do not let the reader write to that person. To refuse it would tell the reader something about them, so its answer is the same as for anybody, and the card says that the rules do not allow it and that the reader could not know. A recipient written out, a tool or an area that is closed is refused as ever.

The gate refuses, and never guesses, when a stand-in is not exactly one it gave this reader, is from before the owner started over, stands in a link or an address, or stands for someone it has no address or name for. While the keychain is locked it refuses all of them.

It also refuses one where the name would show in more places than the text it was written for, or where that text could not be found again:

- in a tag, or in the title of a project, since both show on other items too. A reader names the person in the notes instead;
- in a text message. The whole conversation is read back later, and what the reader wrote cannot be told apart in it as in a mail or a to-do. A text goes to the person its item is with, whom the reader need not name;
- in the subject of an email, or the title of an item, without a word of three letters or more beside it, since section 5 knows a mail by its subject and at times an item by its title.

No text of a proposal may hold a control character other than a line break or a tab. Apps use some of them to tell one field from the next.

### 4. What the reader could try

The reader is a remote model, and the mail it reads can try to steer it. It must not learn who a stand-in is by testing guesses. So these come out the same whether a name or address it guessed is the hidden one or not. Where that does not hold is under Limits.

- A person named twice in one email, once by a stand-in and once by address, is quietly one recipient.
- A proposal made with a stand-in and the same one made with a real name do not count as the same proposal.
- Whether a text is too long is judged with every stand-in at the longest a name can be.
- What it wrote by stand-in is read back without the person in it (section 5).
- An email written by stand-in vouches for nobody, whatever the owner said to it: not for a later email to the same person, and not for what the reader is given of their mail. Core is told not to count it as one the owner wrote (`packages/gate/src/internal/mail-unasked.ts`). Its record makes no other email wait, also when it was altered (ADR 0024). What the owner decided about one is said on the card of the next one with a stand-in, which waits anyway.
- A change that was altered and is put up again (ADR 0024) stays what it was: the same words, with the same people unseen. It ends by itself only when the same words were proposed again. When the same change was proposed in other words, one with a stand-in and one with an address, the card tells the owner that approving both may make it twice.
- What waits for the owner is counted in one way for every proposal with a stand-in, and without a date, whoever else is on it.
- A change that failed because the text could not be sent as written reads as failed, with no reason: the name eido put in may be what could not be sent.
- A stranger can call any word a password, and a password that one mail gives away is hidden in every other. Where it is also the name or the address of someone on a mail, that place reads as it would without: the stand-in, or `[hidden]`. Where people show, or the owner lists them, it is hidden like any other password. Core knows the passwords and the gate the stand-ins, so core leaves such a name in for the gate to hide.
- The answer to a change says that it was made, and not what else is in the app: not whether it can be undone, which can hang on the title of another to-do, and not what is wrong with a part of the item that the reader cannot see. The owner's screens say both.
- An answer to a question has no stand-in in it, and the gate hides words in it for how they look and never because somebody on a source has that name. Core has taken the hidden people out before the model reads a source, so such a word came from somewhere else, such as the question. When the rules changed while core was answering, the answer is withheld.
- A search asks the model nothing (ADR 0023, section 12). It has an item judged or summed up for the next time only where one of its words stands in it once what is hidden is taken out, so what the Mac prepares says nothing about a hidden word. A question goes by the same.
- A search finds a mail of a thread the reader began by the words it wrote in the subject, and by nothing else in it. Any other word could be a part of the name.
- Text by others that looks like one of the reader's stand-ins is hidden, also with letters of another script, marks, signs or spaces in it. That is a best effort. The gate turns back only the exact form, and only one that it gave out, so a look-alike that is missed is something odd to read and names nobody.

A stranger can put any name and address on a mail they send. So a stand-in is given only for whom eido is sure an item is from or with. Whoever else is named on it is hidden.

### 5. What a reader wrote by stand-in, read back

People may be hidden in mail and shown in to-dos. A reader that writes "Call [Person KQR26]" would then read "Call Dana Whitlock" in the list of to-dos. Hiding that name everywhere from then on is no answer: a to-do that named Dana before would change, and so would a name the reader wrote as a guess, only when it is the right one. Hiding it only in that one text has the same fault, as the reader can write a hundred names beside it.

So the gate never looks for a name there. What the reader wrote reads as it wrote it, and anything else is hidden whole. `packages/gate/src/internal/party-writes.ts` finds the items that came from its proposals, and `assistant/own.ts` says how they read.

- **To-dos, projects, reminders and events** are known by the id the change came back with. A field that is exactly what the reader wrote reads as it wrote it, stand-ins and all. Any other field of an item it made is `[hidden]`, also one the owner has changed since. The fields a change did not touch read as always. After an undo, so does the rest, but for what the undo left in place. An event that the owner makes repeat gets another id for each day it is on, with the one it had in it, and stays the same item. A line of the owner's for one event holds on in the same way.
- **The name in such a field decides nothing else.** Whether an item counts as private goes by what the reader wrote. So does what is a password in the rest of it: "The wifi password is [Person KQR26]" hides no name in the title, and a stand-in is itself never taken for a code.
- **Any change that was tried may have happened**, also one that failed or that the owner says did not: a script can stop halfway. A field it was to write reads `[hidden]`, unless the reader wrote it again later. A new item has no id then. So every item of that kind with such a title reads `[hidden]`, whoever it names, unless its dates say that it was made more than two days before or after.
- **Mail** is known by its subject: the one the reader wrote, with any text where a name stands and whatever a mail app puts before it. A mail more than two days older than what the reader sent is not meant.
  - The subject reads as the reader wrote it, with `[hidden]` for the names and `Re:` or the like before it. It is all `[hidden]` when the owner changed it, or when it could be another subject of the reader's too.
  - Of the mail that was sent, the text and the summary read `[hidden]`.
  - A reply is given up to where it repeats another mail, less any line of the reader's own. People and contact details are hidden in it by the names on that mail alone.
  - Where the rules hide people in mail anyway, a stand-in still says whom it is from, unless the reader wrote an address on that email itself.
  - The gate marks such a mail when it asks core for a summary, and what it repeats of another mail is taken off before the model reads it. Any other mail is summed up whole. The two summaries are kept apart.
  - Reply tracking does the same. Core sends the gate who the other party is and which names are in the subject.
- **The replies it hears to such an email (ADR 0026)** read as that mail does. One under another subject is only said to be there (`mayHaveMore`), since other tools show it with the names on it. Someone the reader wrote to by address gets no stand-in there, which would say whose it is. Where any mail hides people, a reply to such an email is left out as well when it is under another subject, since other tools show it with the stand-in. Of any other mail that may be an answer nothing is said: core tells it by the addresses the email went to. An answer goes to whom the email went to, and the reader names nobody for it: to say that an address is not one of theirs would tell. It is a proposal with stand-ins like the first one, under the same subject (`assistant/answering.ts`).
- **A text that a reader proposed** holds no stand-in, but where people are hidden in texts a name in it can be a guess: read back later, it would be hidden only if it is right. So all of such a text reads `[hidden]`, in the conversation, a summary, a search and an answer to a question, whatever is in it. The gate tells core which texts those are, by a hash of the conversation and the words and by when each was sent (`packages/gate/src/internal/texts-written.ts`), and core hides them before anything else reads the conversation. A reaction that comes as a text and quotes one is hidden too.
- **`ask_local` draws on none of it.** "Is the call to Dana?" can be answered with "yes", and no masking helps with that. Core leaves such an item or thread out before the model reads anything, and the gate withholds an answer that used one all the same. What is known only by its title or subject comes with the time it was written, and what is clearly older stays in. Where mail hides people, that goes for every email the reader proposed, as its text may greet a person by a guess.

`intents.written` holds each text of a proposal, cut where a name was put in, and `intents.wording` says that there was one. That is enough to hide the names. What the reader wrote, with its stand-ins, is in the sealed file (`wrote`). While that cannot be read, or once it is gone, `[hidden]` stands for each name.

Whoever changes this must keep one rule: **nothing may depend on whether a name is the hidden one.** The tests write each thing twice, once with the right name and once with a wrong one, and compare every later answer (`assistant/own.test.ts`).

### 6. Names the owner lets everyone see

A person or company in the access rules can have `showName`. Their real name then shows to every remote assistant, in every area, whatever a rule hides. An AI model eido asks still gets a stand-in for them (ADR 0012), since the answer it gives has the name put back. It is a flag in the signed rules and not a list of its own, so there is one place that says who gets what.

- **Adding someone opens access** and takes the passkey. So do another name and one more address on a listed one. `opensAccess` finds this out, and `accessChanges` names it. **Taking someone off** is a tap and holds at once. What was closed is a second layer, and a name shows only when every layer lists it.
- The name that shows is the one on the item. In a text that is what the owner's Contacts call them.
- A person is known by address or number, never by what they call themselves. Behind a domain, only the listed name itself shows: whoever else writes from there stays hidden.
- When someone else on an item uses a listed name, that name is hidden on the item.

### 7. Starting over

The owner can give every reader new letters and an empty table with one tap. Every stand-in given out before is then refused. Numbers go on from where they were and are never given twice, so an old one cannot become somebody else's even if the same letters came up again. This works while the keychain is locked, and it is the way out when the key is lost: a new one is made only when nobody is left behind the old one.

## Limits

- **Context can still say who someone is.** "The florist in Lincoln" is one person, whatever stands where the name was. Someone who gets every word of a mail can often work it out. So can someone who sees names in one place and what happens there next: mail that shows names under another subject, a reply that names them in lower case or by a nickname, an event at the same hour, or whom the owner writes to after they approve a proposal. Hide people in every area, or in none, where that matters.
- **A summary carries few stand-ins, and an answer none.** What the rules hide is taken out before the model on the Mac reads a text (ADR 0023), so what it writes has no names to put stand-ins for. They stand where eido gives the item itself: who it is from, its title and its own words.
- **The owner can vouch for a stranger's list.** Whoever the owner writes to is somebody eido is sure of. An owner who answers all on a mail that a stranger addressed vouches for everyone the stranger put on it.
- **eido is as sure of a sender as the owner's mail provider.** A forged sender that the provider let pass is taken for the real one, and so is the name on it.
- **A mail is known by its subject.** A reply under a changed subject reads like any other mail, and another mail under the same subject reads like a reply. The owner reads every name in a subject on the card before they approve it.
- **A quote is known by how the common mail apps mark it, and by the reader's own words.** Where a mail app does neither, and breaks the lines elsewhere, a few words of the reader's can come back in a reply, with the names on that mail hidden in them.
- **An approved email can carry many stand-ins at once.** Whoever gets it reads all the names. The card lists them.
- **An approved email to an address the reader wrote makes that person someone the owner has written to.** Where a rule goes by that, it then holds for them.
- **An approved email can show whom the rules close.** After the owner approves an email to someone whose mail is closed to the reader, that email is missing from its lists, which tells it that this person is closed.
- **A change that failed keeps its field hidden.** The reader then sees `[hidden]` where the owner's own words may still stand, and cannot replace what it does not see.
- **A search says less about some mail.** What is in the text of a mail of a thread the reader began, or in a file that came with one, is found by no search. A mail that has only the address of someone the owner lists is not found by their name. What the time of a search can tell is in ADR 0023.
- **A password in such a thread is hidden in that mail alone.** In any other mail, what one item names as a password is hidden in the whole answer. Here a name can stand where a password would.
- **A password that holds the name of someone on a mail is hidden there as that name.** The words beside it stay, and so does what stands against the name, unless they have a digit in them as a password does.
- **A text is known by its words.** One that the owner changes in Messages after it was sent reads like any other.
- **An item is known by its id.** A copy of it, or one that its app gave a new id, reads like any other. So does a project that the owner gives a person's name.
- **`ask_local` knows less.** It answers nothing from a thread the reader began by stand-in, or from an item it wrote that way.
- **One address is one person.** Two people who share a mailbox have one stand-in, and one person with two addresses has two.
- **An old copy of the disk brings an old table back.** Numbers given out since that copy was made can then be given to other people. After putting back a copy of the Mac, start over.
- **A damaged file is replaced by an empty one.** Every stand-in is refused then, and people get new ones. The numbers in it start at a random high place, so that an old one is nobody's.
- **What the reader has read stays read.** Hiding a name again stops the next answer and not the last one.
