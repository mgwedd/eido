# Eido for iPhone

A native SwiftUI app (iOS 18 and later, no third-party dependencies). It holds a Secure Enclave key that the gate knows as a device credential (ADR 0016), signs in with Face ID, and asks Eido questions. Approvals, Today, Queue, Activity and Settings open in the web app, which signs approvals.

What is in this version:

- Enrolment with the one-time code from the Mac, and the recovery key screen for the gate's first device.
- Recovery with the recovery key, from the enrolment screen, when no enrolled device can make a code (see Recovery).
- Unlock with Face ID. Every signature asks for a fresh Face ID match.
- Typed Ask: send a question, watch the answer being written (`Accept: text/event-stream` on `POST /api/core/ask`), read the checked answer with its citations, search coverage and counts, and search past conversations.
- Under an answer, the line the web app shows about who read your items: an AI outside eido, or your Mac alone. Restored answers and past conversations have it too.
- A chat reply (`route: "chat"` on the answer, for a greeting, thanks or a general question) shows only its text: core searched nothing, so there are no sources, counts or coverage line, and none is read out. An answer with any other route, no route, or a route this app does not know shows them as before.
- Voice Ask: tap Talk, ask out loud, hear the answer, and keep talking hands-free until you tap Stop (see Voice).
- Today, Queue, Activity and Settings open the web app in Safari.
- Push notifications: the app registers with APNs, tells the gate its token, and opens the matching approval in the web app when you tap a notification.
- Follow-up proposals: an answer that carries follow-ups lists each with its label. "Propose this change" sends the intent to core (`POST /api/core/intents`), which decides whether it needs approval; the app then shows where it went and opens that page of the web app (Queue for an approval, Activity otherwise). The app never signs or approves anything.
- "Ask Eido" in Siri and Shortcuts: speaks Eido's answer to one question, read-only. It needs the iPhone unlocked and an enrolled device, sends `readOnly: true`, and never acts on a proposal; a request to change something is answered in words only. It does not ask for Face ID per question: the unlocked iPhone is the check.

## Build

Requirements: Xcode 27 or later and [xcodegen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`). The Xcode project is generated from `project.yml` and is not committed.

```bash
cd apps/ios
xcodegen
```

Build and run the tests in the simulator:

```bash
xcodebuild test -project Eido.xcodeproj -scheme Eido \
  -destination 'platform=iOS Simulator,name=iPhone 17' CODE_SIGN_IDENTITY=-
```

`CODE_SIGN_IDENTITY=-` signs ad hoc, which the simulator needs for the Keychain. Build only, without tests: use `build` in place of `test`.

Run on your iPhone: copy `Config/Local.xcconfig.example` to `Config/Local.xcconfig` and put your team id in it, then open `Eido.xcodeproj` in Xcode, pick the iPhone and run.

```
DEVELOPMENT_TEAM = ABCDE12345
```

`Config/Local.xcconfig` is ignored by git.

## First run

1. On the Mac, make a one-time code in the web app.
2. Open Eido on the iPhone, enter the server address (the https address on your tailnet, port included, for example `https://eido.example.ts.net:8443`) and the code, and tap Enrol with Face ID.
3. The first device of a gate shows the recovery key once. Store it, then continue.

The server address must be exactly the origin the web app is served from. The gate compares it, port included, in every signed message.

## Recovery

For a lost or replaced iPhone when no other device is enrolled. Voice and a passphrase never unlock anything; recovery only enrols a new Secure Enclave key.

1. On the enrolment screen tap Recover with your recovery key, enter the server address and the recovery key, and tap Start recovery (`POST /api/gate/passkey/recover/start`). The gate starts a 24-hour delay and pushes a `recovery_started` alert to the enrolled devices.
2. The screen shows when the recovery started, when it is ready and when it ends (`GET /api/gate/passkey/status`). If the app is closed, enter the same address and key again: a recovery already pending is picked up, not restarted.
3. To cancel, use another enrolled device or the Recovery card of the web app. This screen cannot cancel; when it next checks the status (Check status, or on returning to the app) it says the recovery is no longer pending.
4. After the delay and before the window ends, tap Complete recovery with Face ID. The app makes a new Secure Enclave key, signs an `eido.device.create` envelope over the challenge from `POST /api/gate/passkey/recover/options`, and posts it with the key to `POST /api/gate/passkey/recover/complete` as `deviceRegistration`. The gate consumes the recovery key, stores the device key, starts the session and returns a new recovery key in one transaction. The new key is shown once, as at first enrolment.

The gate answers every refusal (wrong, used or replaced key, too early, too late, cancelled) with the same 403, and the app says so in one message. A Face ID cancel or a refusal deletes the key the app just made.

## Voice

- Tap Talk in the Ask composer. The app asks for speech-recognition and microphone permission the first time. If either is denied the Ask screen says so and has an Open Settings button.
- Recognition is on the device only: every request sets `requiresOnDeviceRecognition`, so audio never goes to Apple's servers. A language with no on-device model gets a plain message instead of listening.
- A pause of 1.5 seconds ends the question. It goes to the same Ask call as a typed question, with `spoken: true`, and shows in the thread. Core asks no AI outside eido for a spoken question, whatever the access rules open (ADR 0012), because an answer read aloud has no place to say who read an item. Core answers in one piece, so the whole answer is spoken once it arrives; citation tags, sources and figures stay on screen and are not read out.
- After the answer the app listens again until you tap Stop. Speaking over the answer stops it at once and starts the next question. Two minutes of silence, a phone call, or leaving the app also end the loop and release the microphone.
- Voice never approves a write. What you say is only ever a question for Ask: no spoken word signs, approves or confirms anything. The app only hands a proposal to core and opens the web app, so an approval stays on the web app's passkey step.
- Audio and transcripts stay in memory. Nothing in the voice code writes to disk or to a log (`DeviceSpeechTests` scans it), and the transcript is dropped when the turn ends.
- The echo canceller (voice processing) keeps the app's own voice out of what it hears; whether barge-in works well on the speaker can only be checked on an iPhone (#1181).

## Security model

- The device key is a P-256 key in the Secure Enclave (`kSecAttrTokenIDSecureEnclave`) with access control `.privateKeyUsage` and `.biometryCurrentSet`, available only with a passcode set and only on this device. Every signature uses a fresh `LAContext`, so each one prompts for Face ID.
- When Face ID is re-enrolled the system deletes the key. The app notices and sends you back to enrolment with a message saying so; re-enrol this device from the Mac.
- There is no software-key fallback. A device without a Secure Enclave and Face ID (the simulator) cannot enrol and says so.
- The session is the gate's cookie pair, kept by `URLSession` in the system cookie storage. The app sends no bearer token and reads no token.
- `UserDefaults` holds the server address, whether the device is enrolled, and why it is not (revoked or key lost). None of it is secret.
- The Ask thread lives in memory and is dropped when the session ends or the app locks. Nothing is written to disk and the app writes no logs, so no question, answer or search text is logged. The Siri intent keeps nothing: it sends the question and speaks the answer.
- The recovery key lives in memory on its own screen, until you confirm you stored it. The key typed for recovery stays in that screen's field; it is never stored, and the app keeps only the pending window's times.

## Wire format

The app builds the same envelope a platform authenticator would. Binary fields are unpadded base64url.

- `authenticatorData` is `SHA-256(rpId) || 0x05 || 00 00 00 00`. The rpId is the host.
- `clientDataJSON` is `{"type","challenge","origin"}` with type `eido.device.create` at enrolment and `eido.device.get` after.
- The signature is DER ECDSA P-256 SHA-256 over `authenticatorData || SHA-256(clientDataJSON)`.
- The credential id is `base64url(SHA-256(SPKI DER))`, and the public key is sent as SPKI DER.

Routes used: `POST /api/gate/passkey/enroll/options`, `POST /api/gate/device/enroll`, `POST /api/gate/auth/login/options`, `POST /api/gate/auth/login`, `GET /api/gate/passkey/status`, `POST /api/core/ask`, `POST /api/core/voice/turn`, `POST /api/core/intents`, `GET /api/core/conversations/search`, `GET /api/core/conversations/:id`, `POST /api/gate/push/apns`, `POST /api/gate/push/apns/remove` and `GET /api/gate/approvals`.

## Push and approvals

- After unlock the app asks for permission to show alerts, registers for remote notifications and sends the hex token to `POST /api/gate/push/apns` with the device session. A new token (the system rotates it) is sent again; an unchanged one is not. A failed send is retried the next time the session opens. The gate keeps one live token per device.
- If you decline alerts the app sends no token, so the gate has nothing to push to.
- A payload is accepted only when it has exactly the gate's shape: top-level keys `aps`, `category`, `id` and `v` (1), a known category (`approval_waiting`, `recovery_started`, `execution_not_run`, `connector_stopped`, `many_changes`, `routine_result`, `routine_not_run`), and an `aps` dictionary with nothing beyond the category, `mutable-content` and a `loc-key` alert for the same category. Anything else is ignored: no banner, no tap handling. The payload carries no message text; the banner text comes from the app's own `Localizable.strings`.
- Tapping a notification fetches the pending approvals from the gate (`GET /api/gate/approvals`, never the payload) and opens the web app: the card whose id matches, else the only pending approval, else the queue when several are waiting. With nothing pending the app says so in a plain message. For a waiting approval the push `id` is the newest pending approval's id, so the tap opens that approval when several wait; the single-pending and queue fallbacks cover a push whose approval is no longer pending. For `many_changes` it is the id of a run of changes, which the tap opens in Activity. Approvals are signed in the web app, not here.
- A tap that arrives while the app is locked or still launching waits for the unlock, then runs.
- The Queue tab shows a badge with the number of waiting approvals, read from `GET /api/gate/approvals` with the device session (a push carries no count). It is read when the session opens, when the app comes to the front, and when an approval push arrives while the app is in front; a push that arrives while the app is closed or in the background is counted when the app next comes to the front, because the app has no background push mode. The number is held in memory only: locking, signing out or losing the device clears it, an answer that lands after a lock is dropped, and an unreachable gate leaves the last number. Zero shows no badge.
- When the gate refuses the session (revoked or signed out) the app checks the session, which sends it back to enrolment; at that point it unregisters from remote notifications and clears delivered notifications. Before it forgets the key and the session cookie, the app asks the gate to remove this device's token (`POST /api/gate/push/apns/remove`, body `{}`); the local cleanup runs whether or not the gate answers. The gate also removes a device's tokens when the device is revoked, and drops a token that APNs reports as dead. A device that only locks keeps its token.
- The `aps-environment` entitlement is `development` in `Eido/Eido.entitlements`. Automatic signing swaps in `production` for an archive distributed through TestFlight.

## TestFlight

Needs an Apple Developer Program team and an app record for `dev.eido.Eido` in App Store Connect. Nothing about the team is committed: the team id lives in `Config/Local.xcconfig` (ignored by git), and no key or profile is stored in the repo.

1. Copy `Config/Local.xcconfig.example` to `Config/Local.xcconfig` and put your 10 character team id in `DEVELOPMENT_TEAM`.
2. Sign in to your Apple ID in Xcode (Settings > Accounts) so automatic signing can create the distribution certificate and profile, including the Push Notifications capability.
3. Archive:

   ```bash
   cd apps/ios
   scripts/archive.sh
   ```

   This runs `xcodegen`, then `xcodebuild archive -scheme Eido -configuration Release -destination 'generic/platform=iOS' -allowProvisioningUpdates`, and writes `build/Eido.xcarchive`.

4. Upload: open the archive in Xcode (Window > Organizer, Distribute App, App Store Connect), or run `scripts/archive.sh --upload`, which archives and then runs `xcodebuild -exportArchive` with an options file it writes under `build/` from your team id.
5. In App Store Connect, wait for processing, add yourself as an internal tester and install from the TestFlight app.

The archive compiles without a team (checked with `CODE_SIGNING_ALLOWED=NO`). Signing, upload, APNs delivery and the TestFlight install need your team and a real device, and are checked under #1181.

## Limits

- Streamed text is provisional. Core checks the finished answer (citations, counts) and sends it last, and it replaces the text; text the checks drop does not stay on screen. A spoken answer is read from the checked answer, never from the streamed text. If the stream breaks or core sends an error after some text, the question shows the failure and the partial text is dropped. Retry asks again. A core that answers in plain JSON still works: the answer appears at once.
- After a lock and unlock the Ask tab reads the most recent thread back from core (`GET /api/core/conversations?limit=1`, then the thread) and later questions continue it. Restored answers show their text and who read your items for them: core keeps no citations, counts or follow-ups with a stored turn. A question with no stored answer, and digest turns, are left out. If core cannot be reached, or has no thread, the thread starts empty.
- Core asserts the owner role from the web app's role cookie, and accepts the gate's `eido_web_session` cookie, which the app receives at sign-in, as the owner's assertion (ADR 0010, #1330). Core reads the gate's session public key over the data-plane socket, so there is nothing to configure. Core also asks the gate every few seconds whether the session still runs: signing out or removing this iPhone ends what the app can ask of core, a streamed answer included. If the gate is unreachable, core refuses the app's requests.
- Safari has its own cookies. A screen opened in the web app asks for a passkey sign-in there.
- The Swift build is not part of `pnpm verify` or CI, which have no Xcode step. Run the `xcodebuild test` command above before changing this app.
- The simulator has no Secure Enclave and no Face ID. Tests cover the flow with a software key and a fake gate that verifies signatures the way the gate does. Enrolment and unlock with real Face ID, and a spoken exchange (microphone, on-device recognition, barge-in over the speaker), can only be checked on an iPhone (#1181). Tests cover the voice loop with a fake recogniser and synthesizer.
