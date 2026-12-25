# 0026: Memories hold the owner's own words, stay on the Mac and give no permission

Status: accepted (#1485). Built: `packages/core/src/memory/`, `packages/core/src/access/units.ts`, `apps/web/components/memories/`.
Related: ADR 0010, 0012, 0016, 0018, 0023. Behaviour: [Memories](../reference/behavior.md#memories).

## Context

The owner says how they like things: short answers, no meetings before ten, a window seat. eido forgot it with the next conversation. It reads mail, texts and files that anybody can write, and it answers other people in the owner's name. So a memory is useful in the same places where it could do harm: something a stranger wrote could become a wish of the owner's, and something the owner said in private could end up in a reply.

## Decision

1. **A memory is a sentence of the owner's, word for word.** It comes from a message they typed in the chat, or from the list of memories, where they can add, change and delete. The local model only points at the words. Code checks that they stand in the message as a whole statement, and stores them, at most 300 characters each and 100 in all.
2. **Only what was typed counts.** The box in the chat knows whether its text was typed. A question is sent with `typed: true` only when nothing in it was pasted, dropped, put there by the app or spoken, and without that nothing is saved. Core then looks at the message as well (`capture.ts`): it stops at a longer quotation, at a colon, and at an empty, quoted or indented line. The step that picks the words sees that text and the memories there are: no earlier turn, no search result, no mail.
3. **No other way in.** Voice saves nothing, since a microphone hears the whole room (ADR 0016). Nor does the assistant role, a question from the remote assistant, or any tool. The dependency rule `memories-come-from-the-owner` keeps the store out of reach of every connector, parser and extraction.
4. **It is said, and can be taken back.** The answer says that something was kept, changed or not kept, in a sentence that code writes, also when the rest of the turn fails or is stopped. Under it is each memory with Undo. Undo leaves words alone that were changed again since.
5. **Nothing secret is kept.** Words that hold a password, a code, or a card or account number are refused, and taken out before the model picks anything.
6. **It stays on this Mac.** Every request that holds a memory is marked `onMac`, and the router matches it with no bucket: no vendor, and not Apple's on-device model either. All requests of a turn are marked when the message says a memory, or when an earlier turn they read said one or was written with one.
7. **It shapes what goes to others, and is never told there.** Drafts, prepared replies and proposals are written with the memories. Code then reads every one for a memory's words, names, numbers, addresses and days (`told.ts`). Only what the owner asked for counts as already known: a mail that asks "is it 1000 or 1250?" does not make either number known. One that tells a memory is written again without any.
8. **It is an area of the access rules, closed at every setting.** Memories are the area `memories` (ADR 0023). No position of the main dial opens it, by the type of the dial's table, and a new topic does not look there unless the owner adds it. With a line of the owner's, Claude gets them through `look`, as far as the line says. `ask_local` never uses them. A memory names nobody, so no line for a person reaches one.
9. **It gives no permission.** Nothing that decides access or approval reads a memory. When one sounds like a rule ("never show Kai my calendar"), the chat and the list say that a memory cannot do that and lead to Who gets what. The owner makes the rule there.
10. **Forgetting reaches what was made with it.** `memory_turns` links a memory to the turns that said it or were written with it, and a trigger refuses to change or delete one while such links stand. When one goes, or says something else, those turns are left out of every later prompt, summary and search of past chats, prepared replies written with it are dropped, and what the model wrote about it for the access rules is deleted. Work that was under way is held to the same: prompts read the memories and earlier turns when they are built, a proposal is compared once more before it goes to the gate, and an answer that was being written is left out afterwards.

Only the owner reads the list and, since they were said there, the chats (ADR 0010).

## Limits

- **The transcript stays.** The owner still reads what they wrote and what was answered. Deleting a memory takes those turns away from the model, not from the page.
- **A backup made before a memory was deleted still holds it**, until the backup itself is deleted.
- **A browser can only report how text arrived.** A keyboard that hands over the clipboard as typing looks like typing. What core looks for in the message is there for that.
- **A memory told in quite different words, or in another language, passes the check on drafts.** The owner reads every draft before it is sent.
- **The cues are English.** A wish in another language is not noticed in the chat; it can be added in the list.
- **The iPhone app does not say yet that a question was typed**, so nothing is saved from it.
