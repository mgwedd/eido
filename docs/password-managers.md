# Password managers

eido works with a password manager in three places. In none does it read a website login.

- **eido's recovery key:** any manager can save and fill it, Apple Passwords and the ones built into Chrome, Safari, Firefox and Brave included. Nothing to set up.
- **Model API keys:** the gate can read a vendor's key (Anthropic, OpenAI, Gemini or Lumo) from 1Password, Bitwarden or Proton Pass at each call, so the key is not kept in eido. The gate uses the key for that one call. The key is never shown, never sent to core or a remote assistant, and never logged. Design: [ADR 0021](adr/0021-proton-pass-vendor-keys.md). It is off until every step below is done.
- **A password someone wrote down:** when eido notices one in a mail, a text, a file or a to-do, a card helps you move it to any manager. eido opens your manager's own page or says where to find it. The manager makes the new password and keeps it. Nothing to set up.

## The recovery key

The screen that shows the key has "Save in password manager". It sends the key as a new password under the name "eido recovery key", which is what makes a browser or a manager offer to save it. If yours makes no offer, copy the key into a new entry. The recovery page then takes the key from your manager like any password.

If your passkey is in the same manager, keep a printed copy too: losing the manager would lose both.

## Which managers can hold model keys

A manager fits when its maker offers read-only access to a part of the vault you choose, for a program that runs with nobody there to approve each read.

| Manager                 | What you give eido                                                  | Limits                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1Password               | A service account's token, read-only on one vault                   | It cannot be given your Personal, Private, Employee or default Shared vault. Personal and family accounts get 1,000 requests a day; each model call is one |
| Bitwarden               | A Secrets Manager machine account's token, read-only on one project | Secrets Manager is separate from the password vault. The vault itself has no smaller key than the whole of it, so eido does not use it                     |
| Proton Pass             | An access token for an agent, a viewer of one vault                 | Access tokens need a paid Pass plan                                                                                                                        |
| Apple Passwords, Safari | Nothing                                                             | Apple gives a saved login only to an app tied to that login's website. Safari saves to the same keychain                                                   |
| Chrome, Firefox, Brave  | Nothing                                                             | A browser fills logins on web pages. None has a documented way to share one item with another program                                                      |

eido reads one manager at a time. Saving another manager's token deletes the last one's from eido. Until you pick items again, eido uses any model key you typed in before.

## 1. In the manager

Make a vault or project for eido alone and move only the vendor keys there. The token can read everything in it, and the gate cannot make that smaller.

- **1Password:** on 1Password.com, make a service account with read access to that vault. Its vaults cannot be changed later. An "API Credential" item keeps the key in its `credential` field, a login in `password`. A field name with other characters than letters, digits, spaces, dots, dashes and underscores has to be given by its id.
- **Bitwarden:** in Secrets Manager, make a project with one secret per vendor and a machine account that can read it, then make an access token for the machine account.
- **Proton Pass:** make an access token for an agent, grant it that one vault, as a viewer, with an expiry. Granting single items is not enough: `pass-cli vault list` does not show their vault, so eido has nothing to list.

Give the token an expiry where the manager lets you.

## 2. On the Mac

Install the maker's own command, then copy it to a directory that only root can write. The gate refuses a file that anyone else could replace, which rules out the Homebrew directories.

| Manager     | Command    | Settings                                     |
| ----------- | ---------- | -------------------------------------------- |
| 1Password   | `op`       | `EIDO_OP_CLI_PATH`, `EIDO_OP_CLI_SHA256`     |
| Bitwarden   | `bws`      | `EIDO_BWS_CLI_PATH`, `EIDO_BWS_CLI_SHA256`   |
| Proton Pass | `pass-cli` | `EIDO_PASS_CLI_PATH`, `EIDO_PASS_CLI_SHA256` |

For 1Password, with `op` 2.18.0 or later:

```sh
sudo mkdir -p /usr/local/libexec/eido
sudo install -o root -g wheel -m 755 "$(realpath "$(command -v op)")" /usr/local/libexec/eido/op
shasum -a 256 /usr/local/libexec/eido/op
```

Add both lines to `stack.env`, then restart the stack:

```sh
EIDO_OP_CLI_PATH=/usr/local/libexec/eido/op
EIDO_OP_CLI_SHA256=<the hash printed above>
```

Two more settings say where the command connects, when it is not the maker's usual place:

- `EIDO_OP_ACCOUNT_HOST`: your 1Password sign-in address, when it is not `my.1password.com`.
- `EIDO_BWS_SERVER_URL`: your Bitwarden server, such as `https://vault.bitwarden.eu` in the EU. The gate can then reach that name on port 443 and sends it the token, so name only a server you run or trust. One on your own network works.

If the gate runs as its own user, run the `host plane` plan again: it adds the manager's hosts to those that user may reach.

The copy does not update itself. To update, install the new command, repeat the steps and change the hash.

## 3. In eido

Open your password manager from Connections.

1. Choose your manager, paste its access token, give the expiry date if it has one and sign with your passkey. eido stores the token in the gate's vault.
2. Press "Choose from" your manager to list the items the token can see, by title.
3. For each vendor, pick the item, check the field, then sign.
4. Press "Test". It reads each key once and says whether it worked.

A vendor with no item keeps using the key typed on the AI model card, if there is one. A vendor with an item never does: if the manager cannot be read, the request runs on the local model.

## Turning it off

Take the items off, or choose "Remove the token". Taking something away takes a tap, not your passkey. Then revoke the token in the manager. `bws` can go on using a session it started until that session ends, so remove the token in eido too, which deletes the session. Removing the two lines from `stack.env` stops the gate from running the command at all.
