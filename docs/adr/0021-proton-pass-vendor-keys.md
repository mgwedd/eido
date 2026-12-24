# 0021: A model vendor's API key may be read from Proton Pass, per call

Status: accepted. Built: `packages/gate/src/internal/pass/`.
Related: ADR 0001, 0003, 0005, 0006, 0012. Setup: [Proton Pass](../proton-pass.md).

## Context

The owner keeps their secrets in Proton Pass. Proton's `pass-cli` reads it with an access token the owner makes for an agent: read-only if they say so, limited to the vaults they grant, with an expiry and an access log in their Pass account. The gate already uses a small set of secrets for owner-approved purposes. Remote inference is the one where a key kept in Pass saves the owner a copy: each vendor key is otherwise typed into eido and stays in its vault until replaced by hand.

## Decision

1. **What it does.** For a vendor the owner signs, the gate reads that vendor's API key from Proton Pass at each model call, uses it in the one request to that vendor, and drops it. Nothing else in eido can ask for a secret: there is no route, tool or proposal that returns one, on any socket. Core and the remote assistant are not told where a key comes from.
2. **Off by default.** Nothing runs until the Mac names a pinned `pass-cli` (`EIDO_PASS_CLI_PATH`, `EIDO_PASS_CLI_SHA256`), the owner stores a token, and the owner signs a reference. With no signed reference a vendor's key comes from the gate vault, as before.
3. **What is signed.** `approved_proton_pass` holds `{token, tokenExpiresOn?, keys: [{vendor, shareId, itemId, field, title}]}`, the whole replacement each time, under a `policy.set` ceremony on target `proton-pass` (ADR 0005, ADR 0015). _Amended (ADR 0023):_ removing the token, or taking a key off the list, takes a tap and is kept beside the signed settings. `token` says what the change does to the stored token: keep, set or remove. The token is not in the signed payload, so it reaches no control row and no audit hash; it travels once, in the completion body, into the gate vault.
4. **By id, not by name.** The CLI takes the first of several items with one name, so a planted item could answer for the real one. The owner picks from the titles the token can see; the reference is the ids, and the title is kept only to show what was picked.
5. **No fallback.** Once a vendor is read from Pass, a failure (token expired, item gone, no network, binary refused, settings that do not verify) means no key and the request runs on the local model, as any remote failure does (ADR 0012, decision 8). The gate does not reach for an older key in its vault.
6. **How the binary is run.** The gate copies the pinned bytes to a directory only it can write and runs that copy, as it does the file helper (ADR 0006). No shell; arguments are fixed words and `--flag=value` pairs; the environment holds only what the CLI needs, and the token is in the environment of the one `login` call. Standard error is discarded. A failure is one word. One command runs at a time, with a time and size limit.
7. **A pin that no longer matches turns Pass off, not the gate.** `pass-cli` updates itself unless told not to, so a changed file is ordinary. The gate starts, logs `pass_cli_refused`, and the page says the pin needs renewing.
8. **Audit.** Each read appends `pass.read` with the vendor and a hash of the reference and the outcome. Proton's own log shows each read too, with the reason the gate gives.
9. **Egress.** `pass-api.proton.me` joins the gate user's pf allowlist.

## What this loosens

- A process outside the gate's dependency allowlist, not built here, sees the token and the keys it reads. It is Proton's published binary, pinned by the owner. The pin holds it to the bytes the owner chose; it does not say those bytes are good.
- The gate user may reach one more host, whether or not Pass is set up.
- The CLI keeps an encrypted session in the gate's data directory for up to two hours. Its key is in the gate vault. Removing or replacing the token deletes the session.

## Consequences

- A token granted a vault can read everything in it. The setup guide says to make a vault for eido alone and put only the vendor keys there; the gate cannot enforce it.
- The gate cannot read when a token expires, so the owner types the date and the page warns from 14 days before.
- eido's own sign-in tokens stay in the Keychain. Moving them to Pass would make every connector depend on Proton being reachable, and would put the token that opens Pass beside the ones it guards.
- Not verified against a real Proton account: tests use a script in place of the CLI.
