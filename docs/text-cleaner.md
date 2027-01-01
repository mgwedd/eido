# The text cleaner

The owner pastes any text, slides one dial, and private details become stand-ins such as `[Person WXV1]`. They share the clean text wherever they like. When an answer comes back, eido puts the real details back.

## Four parts

1. **Find** (`packages/schemas/src/access/`): `privatePlaces` is the finder the access rules mask with, so there is one set of patterns. `cleanDetails` settles overlaps, joins "Dana" to "Dana Whitlock", numbers each detail once and gives it a place on the dial. Core adds names (`packages/core/src/clean/names.ts`): the people its index knows, and what the local model reads in the text. The model can only add, and what it adds must stand in the text.
2. **Hide**: a filter on the device. The dial never asks a model anything, so sliding back returns the text exactly.
3. **Name**: every text gets three random letters, inside each of its stand-ins. Two texts always differ in two letters, so a slip in one letter never names another text.
4. **Restore** (`restoreText`): a stand-in comes back only when its letters, number and kind fit one saved text. Only the one text an answer belongs to is put back by itself; another text it names waits for the owner's word. A near miss is offered, never applied. What nobody knows stays as it came and is pointed out.

## Where things are kept

| What                                        | Where                                                                              | How long                                              |
| ------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------- |
| The pasted text, the clean text, the answer | The open screen only                                                               | Until it closes, the page is left or the session ends |
| Which stand-in replaced which detail        | `eido-clean.db` beside the control database, sealed with a key from the gate vault | 1, 7 or 30 days, or until deleted                     |
| The letters and dates of a deleted text     | The same file                                                                      | 90 days, so eido can say "deleted December 12"        |

The file is not in the backup (`infra/backup/config.ts` copies named files), so no backup brings a deleted text back. An update of eido copies it while eido is stopped, to put it back if the new version does not start, and removes that copy when the update ends, also one that is stuck. Deleted rows are overwritten in the file. A copy that Time Machine made of the disk, or a piece the disk has not reused yet, can still hold the old row, sealed with a key that stays in the keychain. Every signed-in device reads the same saved texts from the gate; nothing is copied between devices, and none keeps them offline.

## What must stay true

- A password or a sign-in code is hidden at every setting, is never sent back by the finder, and is never saved, also not inside a saved sentence. It also counts when only the title of the text says what it is: a code or a password alone on its line, below "Your sign-in code" or "Wifi password" (`details-title.ts`). A sentence, a name or a phone number below such a title keeps its own kind, because a secret can't be brought back.
- Nothing is put back inside a link, an image, a tag or a mail address (`addresses.ts`): showing or opening it would send the detail to whoever owns the address. The check reads the answer with the details in it, as the most lenient app would. It puts nothing at all into an answer that holds a formula or code that could send a detail on. Restored text is shown as plain text.
- The routes are on the gate's phone listener, behind the owner's session. No assistant tool and no data-plane route reaches them. Core's `/clean/names` is the owner's alone and always uses the local model (`clean.names` is on no list of kinds a vendor may take).
- No text, detail or answer is logged. An audit row holds a hash of the letters.

## What it can't promise

Finding details is best effort. Patterns miss names that look like plain words, and a small model misses some too, so the screen always asks the owner to read the text before sharing it. A clean text can still say who someone is through what it describes. Details left in a stand-in's kind and order (that there are two people and one amount) are visible to whoever reads it.

## Routes

| Route                          | Tier    |
| ------------------------------ | ------- |
| `POST /api/gate/clean/find`    | session |
| `GET /api/gate/clean/saved`    | session |
| `POST /api/gate/clean/save`    | session |
| `POST /api/gate/clean/delete`  | session |
| `POST /api/gate/clean/restore` | session |
| `POST /api/core/clean/names`   | owner   |

Shapes are the `gate-clean-*` and `core-api-clean-*` schemas in `packages/schemas/schemas`.
