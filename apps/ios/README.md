# Eido for iPhone

A native SwiftUI app (iOS 18 and later, no third-party dependencies). It holds a Secure Enclave key that the gate knows as a device credential (ADR 0016), signs in with Face ID, and is one chat: questions and answers, with each part of eido opening as a card among them. Approvals are read and signed here. No screen opens the web app.

What is in this version:

- Enrolment with the one-time code from the Mac, and the recovery key screen for the gate's first device.
- Recovery with the recovery key, from the enrolment screen, when no enrolled device can make a code (see Recovery).
- Unlock with Face ID. Every signature asks for a fresh Face ID match. "Lock eido" holds: only Face ID opens the app again (see Session).
- Typed Ask: send a question, watch the answer being written (`Accept: text/event-stream` on `POST /api/core/ask`), read the checked answer with its citations, search coverage and counts, and search past conversations. What a search found shows before the first word. Stop ends the question on the Mac too (`POST /api/core/ask/stop`, by the `askId` it was sent with) and leaves it in the chat, since a change it asked for may have been made by then. When no clear answer comes back, the app says that it may have gone through and opens What eido did. "Try again" is offered only when nothing can have changed, and sends the same `askId`. Where eido names one of its own cards in an answer, the name opens that card; nothing else in an answer is a link.
- A chat reply (`route: "chat"` on the answer, for a greeting, thanks or a general question) shows only its text: core searched nothing, so there are no sources, counts or coverage line, and none is read out. An answer with any other route, no route, or a route this app does not know shows them as before.
- Voice Ask: tap Talk, ask out loud, hear the answer, and keep talking hands-free until you tap Stop (see Voice).
- Cards: a shortcut, the Everything list or a plain phrase ("what's waiting") opens a card without asking the model. `Things/Thing.swift` is the list of them, with the names, groups, order and phrases the web app uses. A card can also open over the chat at full size.
- Approvals: a proposal is shown in full, as the message, event or change it is, and is approved with Face ID, turned down, or edited. Up to ten of your own plans can be approved together, with one Face ID or, where a tap is enough for each, with one tap (see Approving).
- Your day, bills and dates, replies you owe, documents, transactions, past chats, what eido did (with undo, try again and settle), the text cleaner, connections, profile, devices, alerts and recovery are cards too.
- Setup, updates and health: the guided setup, installing a new version of eido on the Mac with Face ID, and what is wrong with its one next step, all in the Mac's own words (see Setup, updates and health).
- The demo: "Try the demo" on the setup screen opens the whole app on made-up data, answered inside the app by `Demo/DemoServer.swift`. It connects to nothing, says it is a demo on the chat, and drops its data when you leave.
- Push notifications: the app registers with APNs, tells the gate its token, and opens the matching card when you tap a notification.
- Follow-up proposals: an answer that carries follow-ups lists each with its label. "Propose this change" sends the intent to core (`POST /api/core/intents`), which decides whether it needs approval; the app then shows where it went and opens it: the approval, or the entry in What eido did. Proposing never approves.
- Requests: a question that asks for a change comes back with what was proposed, or with the one thing core has to know first, such as which list. The pick goes with your words to `POST /api/core/proposals`, with `spoken: true` when you said them. A request that came to nothing can be kept as a to-do in your own words.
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
3. To cancel, use another enrolled device or the web Admin page. This screen cannot cancel; when it next checks the status (Check status, or on returning to the app) it says the recovery is no longer pending.
4. After the delay and before the window ends, tap Complete recovery with Face ID. The app makes a new Secure Enclave key, signs an `eido.device.create` envelope over the challenge from `POST /api/gate/passkey/recover/options`, and posts it with the key to `POST /api/gate/passkey/recover/complete` as `deviceRegistration`. The gate consumes the recovery key, stores the device key, starts the session and returns a new recovery key in one transaction. The new key is shown once, as at first enrolment.

The gate answers every refusal (wrong, used or replaced key, too early, too late, cancelled) with the same 403, and the app says so in one message. A Face ID cancel or a refusal deletes the key the app just made.

## When the answer to a new key is lost

Enrolment and recovery both end with one POST that hands the gate the new key. From that moment the gate may know it, so the app deletes the key only on a refusal (a 4xx). After no answer, an unreadable one, or a 5xx it signs in with the key:

- The login works: the iPhone is set up. The answer that was lost may have held a recovery key (the gate makes one for its first device and at every recovery). The app then says that it is gone. The gate can't show it again and makes a new one only at a recovery, so the way out is a second device, or a code made on the Mac with `pnpm stack:gate enrol-code`.
- The login is refused: the gate answers an unknown key and an expired challenge alike, so the app reads the gate's status. When no device is set up, or the recovery still waits, the gate never took the key: the app deletes it and says that this iPhone was not set up. Otherwise the key stays.
- The gate can't be reached, or its status proves nothing: the key stays, also over a relaunch, and "Check again with Face ID" tries the login again. No new code is needed. A new code works too, and its key replaces this one. When that brings no recovery key, one may have been lost with the first answer, and the app says so.

## Session

- A session lasts as long as the gate says, 12 hours at most. The app locks itself when that time comes, with a timer while it is in front and before any request when it comes back, so an expired session is not readable off the network either.
- "Lock eido" deletes the session's cookies before anything else, then asks the gate to end the session (`POST /api/gate/auth/logout`, which carries those cookies itself and stores none). `UserDefaults` remembers that you locked it, so a relaunch, a session the gate still has, or an answer that was on its way opens nothing: only a new signed login does. Siri gets no answer until then.
- The gate answers a login with an unknown key and one with an expired challenge with the same 403. One refusal keeps the key and asks to try again. The app forgets the key only when the gate's status says that no device is set up. After a second refused login in a row it offers to set this iPhone up again, and the key stays until a new one is made: an eido that is older than the app can refuse a good key too.

## Voice

- Tap Talk in the Ask composer. The app asks for speech-recognition and microphone permission the first time. If either is denied the Ask screen says so and has an Open Settings button.
- Recognition is on the device only: every request sets `requiresOnDeviceRecognition`, so audio never goes to Apple's servers. A language with no on-device model gets a plain message instead of listening.
- A pause of 1.5 seconds ends the question. It goes to the same Ask call as a typed question, marked `spoken: true`, and shows in the thread. Core answers in one piece, so the whole answer is spoken once it arrives; citation tags, sources and figures stay on screen and are not read out.
- After the answer the app listens again until you tap Stop. Speaking over the answer stops it at once and starts the next question, where the app can keep its own voice out of the microphone (see the last point). Two minutes of silence, a phone call, or leaving the app also end the loop and release the microphone.
- Voice never approves a write. What you say is only ever a question for Ask: no spoken word signs, approves or confirms anything. A typed request may run by itself where your rules allow that; one you spoke never does, because core sees `spoken: true` and leaves every change that comes of it waiting for a press, with Face ID wherever the gate asks for a signature.
- Audio and transcripts stay in memory. Nothing in the voice code writes to disk or to a log (`DeviceSpeechTests` scans it), and the transcript is dropped when the turn ends.
- The echo canceller (voice processing) keeps the app's own voice out of what it hears. Where it can't be turned on, the app does not listen while it speaks and starts again when the answer has ended. Whether speaking over the answer works well on the speaker can only be checked on an iPhone (#1181).

## Security model

- The device key is a P-256 key in the Secure Enclave (`kSecAttrTokenIDSecureEnclave`) with access control `.privateKeyUsage` and `.biometryCurrentSet`, available only with a passcode set and only on this device. Every signature uses a fresh `LAContext`, so each one prompts for Face ID.
- When Face ID is re-enrolled the system deletes the key. The app notices and sends you back to enrolment with a message saying so; re-enrol this device from the Mac.
- There is no software-key fallback. A device without a Secure Enclave and Face ID (the simulator) cannot enrol and says so.
- The session is the gate's cookie pair, kept by `URLSession` in the system cookie storage. The app sends no bearer token. It reads the cookies only to end their session after it has deleted them.
- No redirect is followed. A 3xx is a failed request, so a server can't turn a harmless request into an approval or send it to another host.
- `UserDefaults` holds the server address, whether the device is enrolled, why it is not (revoked, key lost, or an answer that was lost), whether you locked the app, and the light or dark look you chose. None of it is secret.
- The chat and every card live in memory and are dropped when the session ends or the app locks: `Session` holds them, and one is made per unlock. Nothing of them is written to disk and the app writes no logs, so no question, answer or search text is logged. The Siri intent keeps nothing: it sends the question and hands the answer to Siri or the shortcut that asked.
- The recovery key lives in memory on its own screen, until you confirm you stored it. The key typed for recovery stays in that screen's field; it is never stored, and the app keeps only the pending window's times.
- A recovery key and a restored text can't be selected, because the system's Copy sends what it takes to your other devices. Their Copy buttons, and the one of a reply, use a clipboard entry that stays on this iPhone and goes after 10 minutes.
- An open session and a recovery key are covered while the app is not in front, by a window above every sheet and card. The setup screen is covered only in the background, so that Face ID and a question for permission don't hide the form. A screen recording or a mirrored screen shows what you see.

## Approving

The gate decides what an approval needs; the phone never lowers it.

1. `POST /api/gate/approvals/:id/nonce` returns the exact payload text, its hash and a single-use nonce.
2. `CheckedApproval` hashes the bytes it received, compares that with the gate's hash, and parses the same bytes with `StrictJSON`, which refuses a repeated key, so the text has one reading. The kind must be the one the gate named. Only a `CheckedApproval` can be drawn or signed.
3. `ApprovalContent` turns the payload into the screen. A field it does not know is shown as it is; a payload it cannot show in full has no Approve button. `ApprovalText` writes out what a screen would hide: characters with no shape ("[U+200B]"), line breaks inside a value of one line, and long blank gaps ("[9 empty lines]"). Whom it reaches stands right above the buttons and in the Face ID prompt.
4. Face ID signs `SHA-256` of the canonical JSON `[payloadHash, intentId, nonce]`, computed on the phone. Several approved together sign `["eido.approval-batch.v1", [[payloadHash, intentId, nonce], ...]]`, in the order shown.
5. Where the gate answers `confirm: "tap"` (eido can undo it and nobody else is told), a press is enough and goes to `POST /api/gate/intents/tap` with the hash of the payload that was shown. Anything else, or no answer, asks for Face ID. The gate checks again and refuses a tap for a kind that needs a signature. Several that each need only a tap go together to the same route; when one of them needs more, all of them are signed.

Approve stays off for 0.7 seconds after another proposal comes on screen, so a second quick tap approves nothing unread. Install stays off as long after an update is offered or the offer changes. A forward can be approved only once the email it passes on has loaded, and 0.7 seconds after that: it is eido's own copy from core, not part of the signed payload, and the screen says that it can't be checked against the one that is sent.

A decision is sent once. When no answer comes back, or a 5xx, the screen says that it may or may not have happened, and opens What eido did. Turning something down needs no Face ID. An edit is stored by the gate as a new proposal, which is shown again and approved like any other.

A change that was altered after it was approved never runs. What eido did shows the approved copy beside what it became (`GET /api/gate/executions/:id/altered`). The gate matched that copy to the approval; the phone keeps none of its own, so the screen says that the Mac did it. The two are compared as they were stored and drawn through `ApprovalText`. "Send what I approved" asks for a new proposal (`POST .../altered/resend`), which opens only when its payload hashes to what the gate says and is, byte for byte, the text on screen. It is read and signed like any other.

Changes to eido's own settings go through `ControlApproval`: the gate prepares, the phone checks that the prepared change is the one asked for and computes the challenge `["eido.control.v1", purpose, target, id, payloadHash, nonce]` itself, and Face ID signs it.

The three layouts are tested against `packages/schemas/vectors`, the same files the gate and the web app use.

## Setup, updates and health

The steps, checks, words and buttons of these three cards come from the Mac. The app holds no list of its own, so a step added there shows here without a new app.

- **Set up eido** and **Is eido healthy** draw `GET /api/gate/setup`. A step shows what it lets eido or a company read or do beside its button, always. The Mac notices most steps by itself; the card reads again while one waits for that. What was done or left for later is written down on the Mac (`POST /api/gate/setup/records`), so the setup goes on where it stopped.
- A button opens another card, asks for a repair that is safe to run twice (`POST /api/gate/setup/repairs`), or has eido write a setting (`POST /api/gate/setup/settings`). For a setting, and for starting or restarting a part, the gate wants a Face ID match from the last five minutes. That one is signed as a sign-in and approves nothing.
- What only the Mac can do is shown with where to do it: a Terminal command, whole and with a copy button, or a pane of System Settings. A link opens only on https and at a site eido's own steps use; any other address is shown as text. A card this app does not have says to open it in eido on the Mac. Secrets are typed on the Mac, never here.
- **Update eido** draws `GET /api/gate/update`. Install signs one offer: the exact version, the one it replaces, the offer and when it ends, under purpose `policy.set` and target `stack_update:install` (ADR 0024). The app builds that from what is on screen and signs nothing else. It then follows the update. eido is away for about a minute of it, which the card says and does not call an error. If no answer to the approval came back, it says so and looks whether an update started. Only the Mac's answer says that it went in, went back or got stuck.
- The iPhone app itself updates through the App Store or TestFlight.

The backup and the record of every step come from `GET /api/gate/backup/status` and `GET /api/gate/audit/chain`, and the parts that run from `GET /api/gate/admin/stack`.

## The copy on this iPhone

`Pocket/` keeps an encrypted copy of what eido has indexed, so it can be read and searched while the Mac is out of reach, and takes drafts and decisions for when it is back. It is off until the owner turns it on: the iPhone asks with its own signature, and a passkey on the Mac allows it. The app talks only to the Mac, as ever. `Pocket` is what the screens use.

- **Three keys, each with a Face ID of its own.** The device key signs. The copy key opens the copy, and the draft key opens the outbox. The last two are P-256 key agreement keys in the Secure Enclave with `.biometryCurrentSet`, and no match is ever used for two of them. A key made for a Face ID that is no longer set up counts as gone.
- **At rest there are only sealed bytes,** in Application Support/Pocket, readable after the first unlock and in no backup. A ticket fetches them and opens none, so iOS can bring the copy up to date while the iPhone is locked (`PocketVisits`). It has no push for this.
- **What is opened lives in memory.** Each part is a SQLite file that is read with `sqlite3_deserialize`: read-only, checked page by page, and only when its schema is the one of the format to the letter. An authorizer refuses everything but the app's own reads. All of it is dropped when the app locks or leaves the screen, and the parts when iOS asks for memory.
- **It says how old it is, and closes** after the days the owner chose without the Mac, or when this iPhone's clock is behind the last time they met. A list older than the one opened last is refused.
- **A newer copy replaces the open one at once.** Parts that are no longer in it are deleted before anything new arrives.
- **Only the Mac ends a copy, or the owner here.** That is the end of its own ticket (`pocket_off`), or the gate saying that it is off or that another one is on. A session that is over, a refusal, a Mac that is busy or away, and a new Face ID erase nothing.
- **The outbox** (`PocketOutbox`) seals each draft and decision on its own. Writing asks for no Face ID, reading does. Turning the copy off leaves it alone. A new Face ID ends its key, and the app then says that what was in it is lost.
- **A yes given away from the Mac** is the same signature over the same checked payload as any other (see Approving), over a nonce that came with the copy. The gate checks it when it arrives, by its own clock. It runs once, or the entry says why it did not. Before anything is sent, the app shows the gate the newest row of its log that it has seen (`POST /api/gate/pocket/meet`). A gate that no longer has that row runs from an older copy of its database, and gets no yes from before.
- **From the moment an entry leaves it can't be changed or taken back.** When its answer is lost the app asks by sending it again, which the Mac answers without doing it twice. With no Mac to ask, the entry says that it may have run.

## Wire format

The app builds the same envelope a platform authenticator would. Binary fields are unpadded base64url.

- `authenticatorData` is `SHA-256(rpId) || 0x05 || 00 00 00 00`. The rpId is the host.
- `clientDataJSON` is `{"type","challenge","origin"}` with type `eido.device.create` at enrolment and recovery, `eido.device.login` to sign in and step up, and `eido.device.get` to approve something or change a setting. The gate refuses each type anywhere else: it picks a login's challenge, so a login signature must never pass for an approval.
- The signature is DER ECDSA P-256 SHA-256 over `authenticatorData || SHA-256(clientDataJSON)`.
- The credential id is `base64url(SHA-256(SPKI DER))`, and the public key is sent as SPKI DER.

The routes are in `GateClient`, `CoreClient` and the extensions beside each card.

## Push and approvals

- After unlock the app asks for permission to show alerts, registers for remote notifications and sends the hex token to `POST /api/gate/push/apns` with the device session. A new token (the system rotates it) is sent again; an unchanged one is not. A failed send is retried the next time the session opens. The gate keeps one live token per device.
- If you decline alerts the app sends no token, so the gate has nothing to push to.
- A payload is accepted only when it has exactly the gate's shape: top-level keys `aps`, `category`, `id` and `v` (1), a known category (`approval_waiting`, `recovery_started`, `execution_not_run`, `connector_stopped`), and an `aps` dictionary with nothing beyond the category, `mutable-content` and a `loc-key` alert for the same category. Anything else is ignored: no banner, no tap handling. The payload carries no message text; the banner text comes from the app's own `Localizable.strings`.
- Tapping a notification fetches the pending approvals from the gate (`GET /api/gate/approvals`, never the payload) and opens a card: the approval whose id matches, else the only one that waits, else the waiting list. With nothing pending the app says so in a plain message. For a waiting approval the push `id` is the newest pending approval's id, so the tap opens that one when several wait. The other categories open What eido did, Connections and Recovery.
- A tap that arrives while the app is locked or still launching waits for the unlock, then runs.
- The Waiting for you shortcut shows how many approvals wait, read from `GET /api/gate/approvals` with the device session (a push carries no count). It is read when the session opens, when the app comes to the front, and when an approval push arrives while the app is in front; a push that arrives while the app is closed or in the background is counted when the app next comes to the front, because the app has no background push mode. The number is held in memory only: locking, signing out or losing the device clears it, an answer that lands after a lock is dropped, and an unreachable gate leaves the last number.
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
- After a lock and unlock the chat reads the most recent thread back from core (`GET /api/core/conversations?limit=1`, then the thread) and later questions continue it. Restored answers show their text only: core keeps no citations, counts or follow-ups with a stored turn. A question with no stored answer, and digest turns, are left out. If core cannot be reached, or has no thread, the thread starts empty.
- Core asserts the owner role from the web app's role cookie, and accepts the gate's `eido_web_session` cookie, which the app receives at sign-in, as the owner's assertion (ADR 0010, #1330). Core reads the gate's session public key over the data-plane socket, so a core with `EIDO_CORE_ROLE_PUBLIC_KEY` set serves the app with nothing more to configure. If the gate is unreachable, core refuses the app's writes.
- Signing in to a Google account opens Google's page in the browser, because Google allows no sign-in inside an app's own view. It returns to the web app.
- `.github/workflows/ios.yml` builds the app and runs its tests on a simulated iPhone for every change here. `EidoUITests` walks through the demo and keeps a picture of each main screen, in light, dark and large text, with the run; `AccessibilityTests` runs Apple's accessibility audit over them. The build is not part of `pnpm verify`.
- The simulator has no Secure Enclave and no Face ID. Tests cover the flow with a software key and a fake gate that verifies signatures the way the gate does. Enrolment, unlock and approving with real Face ID, and a spoken exchange (microphone, on-device recognition, barge-in over the speaker), can only be checked on an iPhone (#1181). Tests cover the voice loop with a fake recogniser and synthesizer.
