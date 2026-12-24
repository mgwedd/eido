# Proton Pass

eido can read a model vendor's API key (Anthropic, OpenAI, Gemini or Lumo) from Proton Pass at each call, so the key is not kept in eido. The gate uses the key for that one call. The key is never shown, never sent to core or a remote assistant, and never logged. Design: [ADR 0021](adr/0021-proton-pass-vendor-keys.md). It is off until every step below is done.

## 1. In Proton Pass

1. Make a vault for eido alone and move only the vendor keys there. Keep each key in the item's password field, or note the name of the field that has it.
2. Make an access token for an agent: grant it that one vault, as a viewer, with an expiry. Granting single items is not enough: `pass-cli vault list` does not show their vault, so eido has nothing to list.

Access tokens need a paid Proton Pass plan.

## 2. On the Mac

Install `pass-cli` from Proton, then copy it to a directory that only root can write. The gate refuses a file that anyone else could replace, which rules out the Homebrew directories.

```sh
sudo mkdir -p /usr/local/libexec/eido
sudo install -o root -g wheel -m 755 "$(realpath "$(command -v pass-cli)")" /usr/local/libexec/eido/pass-cli
shasum -a 256 /usr/local/libexec/eido/pass-cli
```

Add both lines to `stack.env`, then restart the stack:

```sh
EIDO_PASS_CLI_PATH=/usr/local/libexec/eido/pass-cli
EIDO_PASS_CLI_SHA256=<the hash printed above>
```

If the gate runs as its own user, run the `host plane` plan again: it adds `pass-api.proton.me` to the hosts that user may reach.

This copy does not update itself. To update, install the new `pass-cli`, repeat the commands and change the hash.

## 3. In eido

Open Proton Pass from Connections.

1. Paste the access token, give its expiry date and sign with your passkey. eido stores the token in the gate's vault.
2. Press "Choose from Proton Pass" to list the items the token can see, by title.
3. For each vendor, pick the item and the field, then sign.
4. Press "Test". It reads each key once and says whether it worked.

A vendor with no item keeps using the key typed on the AI model card, if there is one. A vendor with an item never does: if Pass cannot be read, the request runs on the local model.

## Turning it off

Take the items off, or choose "Remove the token". Taking something away takes a tap, not your passkey. Then revoke the token in Proton Pass. Removing the two lines from `stack.env` stops the gate from running `pass-cli` at all.
