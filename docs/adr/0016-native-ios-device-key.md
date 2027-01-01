# 0016: The native iOS app signs with a Secure Enclave device key

Status: accepted (#1170). Gate side built in #1170; the iOS app itself is #1169.
Related: ADR 0004 (web transport), 0005 (control state), 0009 (tiers), 0012 (remote inference)

This ADR changes the gate boundary: it adds a second credential type the gate accepts for login, step-up, approvals and signed control changes.

## Context

The owner wants a native, voice-first iOS app (#1169) next to the PWA. Today every authority in the gate rests on a WebAuthn passkey for the relying party `<host>.ts.net`, with the origin `https://<host>.ts.net:8443` compared exactly (ADR 0004). A native app can use that passkey only through `ASAuthorizationPlatformPublicKeyCredentialProvider`, and iOS lets an app assert for a relying party only when the domain lists the app in its `apple-app-site-association` (AASA) file under `webcredentials`. The owner also asked whether a voice match plus a spoken passphrase could count as authentication, so the app can be used hands-free.

## Decision 1: a Secure Enclave device key, not associated domains

The app makes its own P-256 key in the Secure Enclave and enrols it with the gate as a second credential type, `device`.

- **The key.** `SecKeyCreateRandomKey` with `kSecAttrTokenIDSecureEnclave` and an access control of `.privateKeyUsage` and `.biometryCurrentSet`. The private key cannot leave the Enclave, and every signature needs a fresh Face ID or Touch ID match. Adding or removing a fingerprint or face invalidates the key, so a new biometric enrolled by someone who knows the device passcode cannot use it.
- **Enrolment needs a code.** The app enrols with the same single-use enrolment code a passkey needs: issued on the Mac (`pnpm stack:gate enrol-code`) or from the web app through a signed ceremony (ADR 0009 Decision 2). No session can enrol a key without one. The app fetches a challenge from `POST /passkey/enroll/options`, signs an enrolment envelope with the new key (proof of possession) and posts it to `POST /device/enroll` (public tier, rate-limited like `/passkey/enroll`). The credential id is base64url(SHA-256(SubjectPublicKeyInfo DER)), so it is bound to the key. Enrolment stores the row, starts a session and, if it is the first credential, issues the recovery key, exactly as a passkey enrolment does.
- **The signature is WebAuthn-shaped.** The app builds what a platform authenticator would: `authenticatorData` is SHA-256(rpId), flags UP|UV, and a zero counter; `clientDataJSON` is `{"type", "challenge", "origin"}` with the gate's configured origin and type `eido.device.create` (enrolment), `eido.device.login` (login and step-up) or `eido.device.get` (approvals, batches and control changes). It signs `authenticatorData || SHA-256(clientDataJSON)` with ECDSA P-256 SHA-256. The gate verifies it with the same code as a passkey: origin, rpIdHash, UP and UV, the challenge, the signature and the counter. The only difference is the type string, chosen by the row's `kind`, so a device signature is never accepted from a passkey row or the reverse. Login has its own type because the app cannot tell what a login challenge is: it signs the value the server sends. A signature given to sign in can therefore never stand in for an approval, whatever challenge it was made over.
- **Recovery enrols a device key too (#1333).** When every device is lost, the app recovers with the owner's recovery key on the same public routes the web app uses (issue 682): `POST /passkey/recover/start` begins the 24-hour delay and pushes `recovery_started`, `GET /passkey/status` shows the pending window, and any enrolled passkey or device key cancels it from the Recovery card of the web app or the iPhone app (the recovering iPhone cannot cancel). After the delay and before the window ends, `POST /passkey/recover/options` gives a registration challenge and `POST /passkey/recover/complete` takes `{recoveryKey, deviceRegistration}`: the gate checks the registration exactly as `POST /device/enroll` does (`eido.device.create`, the key-bound credential id, proof of possession) and, in the one roster transaction a passkey recovery uses, consumes the recovery key, stores the `device` credential, starts the session and issues the replacement recovery key. A refusal is the same generic 403 either way, and the audit row holds the outcome.
- **Replay** is stopped as it is for passkeys: every challenge (login, step-up, approval nonce, control nonce, registration) is single-use and consumed in the transaction that acts on it. The device counter stays 0, which the gate already accepts for authenticators without a counter.

### Rejected: associated domains (AASA)

- Apple fetches the AASA file from its CDN, from `https://<domain>/.well-known/apple-app-site-association` on port 443 over the public internet. The tailnet host is not reachable from there, so the file needs Funnel or another public route. ADR 0004 keeps Funnel off for Eido and leaves 443 to the host's other apps; a public route for one file breaks both and exposes the host name and a listener to the internet.
- The `?mode=developer` bypass fetches the file from the device instead, but works only in development-signed builds with developer mode on each device, not TestFlight or App Store builds.
- It would also bring a second origin into the WebAuthn config, since an app assertion does not carry the web origin.

### Rejected for now: App Attest

App Attest would prove the key lives in a genuine copy of the app. It needs CBOR and X.509 chain parsing in the gate (new code or a dependency the allowlist does not have) and a network round trip to Apple at enrolment. The enrolment code already proves the owner's presence at the Mac or behind a signed ceremony, and the owner installs the app on their own phone. Like a passkey with attestation `none`, the gate cannot see that the key is in the Enclave or that it is biometric-gated; that residual is accepted (see Threat model).

## Decision 2: voice match plus a passphrase is not a gate credential

The owner's idea: a voice match plus a passphrase counts as authentication. It does not, as far as the gate is concerned.

- **What it may unlock**, inside the app and only over a gate session a device-key login already opened:
  - reads: briefs, the approval queue, the audit view, mail and calendar summaries the app already shows under the `session` tier;
  - proposals: dictating a draft, an intent or a settings proposal (ADR 0015), which still waits in the queue for the owner. The app marks a question it heard (`spoken: true` on `POST /api/core/ask`), core passes the mark on with whatever it proposes, and the gate then raises an auto tier to approval, so no permission lets something said aloud run by itself. Text dictated with the iOS keyboard counts as typed here, because iOS does not tell the app;
  - low-risk step-up inside the app: un-hiding content the app blurs on a lock screen, or resuming a conversation after the app was backgrounded.
- **What it never unlocks:** a gate session, an `elevated` step-up, or any `signed` route. Login, step-up, every approval and every signed control change take a fresh device-key signature, and that key needs Face ID or Touch ID. The gate has no route that accepts a voice or passphrase result, and the app holds no key that a voice match releases.
- **Why.** A voice match and a spoken phrase are both shared secrets that leak and replay:
  - a voice can be cloned from a few seconds of audio, from a call, a video or a voicemail;
  - a spoken passphrase is heard by anyone nearby and picked up by other microphones;
  - both can be replayed from a recording to the phone's microphone;
  - the result is the app's own say-so: there is no key behind it that the gate could check, so a compromised or modified app could claim a match it never made.
    A biometric device-key signature is bound to hardware the attacker does not hold and to a fresh, single-use challenge, so a recording or an overheard phrase gains nothing.

- Built in #1193: a voice turn (`POST /api/core/voice/turn`, `docs/reference/behavior.md`) answers a spoken question through the Ask pipeline on the models on the Mac only: a spoken answer has no place to say that an AI outside eido read something, so none is asked (ADR 0012). It executes nothing: a write comes back as a proposal for the device-key step. The Siri App Intent sends `readOnly: true`, so a turn started from Siri reads only and proposes nothing. An answer can quote mail, so the intent runs only while the iPhone itself is unlocked (`requiresLocalDeviceAuthentication`: an unlocked Apple Watch does not count), and it asks core nothing until the gate's status says that this iPhone's session is running. With no session, with no device key, or when the gate can't be reached, Siri says to open the app and sign in. Talk in the app does not use this route: it asks through `POST /api/core/ask` with `spoken: true`.
- Memories (ADR 0027) and routines (ADR 0028) have their cards in the app, on the same routes and with the same session checks as the web. The app keeps neither: both are read from the Mac and held in memory.

## Decision 3: session shape, revocation and push

- **The same session cookie.** A device-key login or enrolment sets the same `eido_gate_session` cookie (`Path=/api/gate; HttpOnly; Secure; SameSite=Strict`; the session ends after 12 hours by the gate's clock, and the browser keeps the cookie longer so that the gate can say whether its key still stands) and web session cookie as a passkey. `URLSession` keeps them in `HTTPCookieStorage`; the app reads them only to sign out with them, after it has deleted them: to end the session, and to have the gate drop its push token. No bearer token is added: one session model, one expiry, one revocation path. POSTs need `application/json`, as for the PWA.
- **Revocation** goes through the existing devices list: `GET /passkeys` now shows each credential's `kind`, and `pnpm stack:gate passkeys revoke <fingerprint>` revokes one on the Mac, over the control socket. Revoking a device key ends its sessions at once, because every session lookup joins on an unrevoked credential, and refuses its next assertion. Since #1229 the phone listener revokes too (`POST /passkeys/revoke`), signed with a fresh passkey or device-key assertion and never for the last passkey, so a stolen phone or session alone cannot revoke the owner's other keys. When the app comes back from the background it keeps its cover up and has its cards read nothing until the gate says that the session still runs, so a phone that was removed meanwhile shows nothing again, also while it is offline.
- **Push.** A native app gets an APNs device token, not a Web Push subscription. It registers through the same signed `policy.set` push-binding ceremony as Web Push, signed with the device key, and payloads stay content-free. The APNs sender (a token-signing key in the gate vault and its egress host) was a separate gate change under #1169.
  - Built in #1176: the token registers through a session-tier route (`POST /push/apns`, the device's `eido_gate_session`) rather than a signed `policy.set`. A token only receives content-free pushes the owner's own Web Push settings already allow, and the route changes no policy; revoking the device removes its tokens.
  - Built in #1199: a pending-approval push carries the newest pending approval's id (a random UUID) as its `id`, so a tap opens that approval when several wait; still no count, intent or text. A device removes its own tokens through `POST /push/apns/remove`, session tier with the body `{}`: it reaches only the session's own device credential, is idempotent and is audited as `push.apns_removed` (reason `unregistered`, no token). The app calls it when the owner removes this iPhone, or when its key is lost or was revoked, after it has deleted the key, the session and its cookies.

- **Approving in the app** (built in #1467). The app shows a proposal in full. It hashes the payload bytes it received, refuses them when the hash is not the gate's or when a JSON key repeats, and draws the screen from those bytes only. It then signs a challenge it computes itself, or, where the gate says that a tap is enough (ADR 0023), sends the hash of what was shown with no signature. The web app keeps approving with a passkey; the gate treats the two alike. Where a payload names something by a hash, as `email.sort` does its list of messages, the app shows what the gate reads from it, checked group by group against the signed payload, and Approve waits for it.
- **Nothing read from the Mac is written to the iPhone's disk, with one exception:** the copy that stands in while the Mac is away. It lies there sealed, only Face ID or Touch ID gives up the key that opens it, and it is made only when the owner allows it with a passkey. A yes given in the copy is signed by the device key over what was shown and does nothing until the Mac has it; what clears mail is decided on the Mac, which alone can show whose mail it is (`apps/ios/README.md`, The copy on this iPhone).

## Gate changes (built in #1170)

- `credentials.kind` (`passkey` or `device`, default `passkey`), a new migration; existing rows are passkeys.
- The three assertion checks (login and step-up, intent approval, signed control change) pick the clientData type from the row's kind; for a device key, login and step-up take `eido.device.login` and the other two `eido.device.get`.
- `enrolDeviceWithCode` and `POST /device/enroll` (public, rate-limited), with the `GateDeviceEnrolRequest` and `GateDeviceRegistration` schemas. Recovery (issue 682) enrolled a passkey only until #1333, which added the `deviceRegistration` body to `POST /passkey/recover/complete` (`recoverDeviceWithKey`).
- The control checkpoint roster (ADR 0005) records `kind: "device"` on device entries, so changing a row's kind in the database is detected like any other roster edit. Passkey entries are written as before, so existing records keep their hashes.
- `GatePasskeyList` items carry an optional `kind`, and the passkeys CLI prints it.
- `docs/gate-signed-control-changes.md` says a signed ceremony accepts either credential type.

## What does not change

- No new route moves money or deletes anything permanently (invariants, ADR 0009).
- Tiers, nonces, payload hashes and challenge layouts are unchanged; a device key signs the same challenges as a passkey.
- No new dependency in the gate: the device key is verified with `node:crypto`, like passkeys.

## Threat model

| Threat                                         | Outcome                                                                                                                                                                          |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phone stolen, locked                           | The key needs Face ID or Touch ID; the session cookie alone reaches the `session` tier, which is reads and what a tap is enough for (ADR 0023), for at most 12 hours. Revoke it. |
| Phone stolen with the passcode                 | A new face or finger invalidates the key (`.biometryCurrentSet`); the passcode does not unlock it. Revoke it.                                                                    |
| Recorded or cloned voice, overheard passphrase | Reaches only what the app gates locally over an open session; never a gate session, step-up or signature.                                                                        |
| Replayed signature                             | Refused: every challenge and nonce is single-use.                                                                                                                                |
| Signature from another key                     | Refused: the signature must verify with the enrolled public key of the claimed credential.                                                                                       |
| Enrolment by someone else                      | Needs a single-use code from the Mac or a signed ceremony.                                                                                                                       |
| Modified app holding a software key            | Possible only with an enrolment code; the gate cannot tell (no App Attest). Accepted, as with attestation `none` for passkeys.                                                   |
| Database edit changing a credential's kind     | Detected by the control checkpoint, which records device entries' kind.                                                                                                          |
