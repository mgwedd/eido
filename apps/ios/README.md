# Eido for iPhone

A native SwiftUI app (iOS 18 and later, no third-party dependencies). It is one chat: questions and answers, with each part of eido opening as a card among them. It holds a Secure Enclave key that the gate knows as a device credential (ADR 0016), signs in with Face ID, and reads and signs approvals itself. No screen opens the web app.

## Put it on your iPhone

You need a Mac with Xcode 26 or later (CI builds with 26.6), an Apple Developer Program membership (a free Apple account can't sign the push notifications the app asks for), and an iPhone with Face ID or Touch ID, a passcode and Tailscale.

1. Update eido on the Mac first, in its checkout: `git pull && pnpm stack:update`. Then update the app too: when one of them signs or checks logins the older way, the login is refused.
2. In Xcode, sign in to your Apple account (Settings > Accounts).
3. In the eido checkout, make the project, with your 10 character team id in `Config/Local.xcconfig`:

   ```bash
   brew install xcodegen
   cd apps/ios
   cp Config/Local.xcconfig.example Config/Local.xcconfig   # then put your team id in it
   xcodegen
   open Eido.xcodeproj
   ```

4. Connect the iPhone, pick it beside the Eido scheme and press Run. The first time, iOS asks for Developer Mode (Settings > Privacy & Security > Developer Mode). Xcode makes the certificate and the profile, and registers the iPhone and the bundle id `dev.eido.Eido` with your team.
5. Get a one-time code: Add a device on the Passkeys and devices card, or `pnpm stack:gate enrol-code` on the Mac when no device is set up yet.
6. In the app, tap Set up with your Mac, enter the address of the web app, port included (`https://eido.example.ts.net:8443`), and the code, and tap Set up with Face ID. The first device of a gate shows the recovery key once: store it, then continue.

The project and `Config/Local.xcconfig` are ignored by git: run `xcodegen` again after a pull. The address has to be the one the web app is served from, because the gate compares it in every signed message.

Push needs an APNs key on the Mac as well (`infra/keychain-vault.md`), with `EIDO_APNS_TOPIC=dev.eido.Eido`, and `EIDO_APNS_ENVIRONMENT=development` for a build run from Xcode or `production` for TestFlight.

## Send a build to TestFlight

Do the steps above once first: signing an archive needs a registered iPhone. The app needs a record in App Store Connect too (below). Then:

```bash
cd apps/ios
scripts/archive.sh --upload
```

It first runs `scripts/store-ready.sh`, which lists what the store text still needs from you before the App Store (TestFlight does not wait for it): the support address, and the page where people get eido for the Mac. Then it takes the team id from `Config/Local.xcconfig`, runs `xcodegen`, builds `build/Eido.xcarchive` and sends it to App Store Connect. Xcode raises the build number at the upload. Without `--upload` it stops at the archive, to send from Xcode's Organizer. When App Store Connect has processed the build, install it from the TestFlight app. The version is `MARKETING_VERSION` in `project.yml`.

## What only the owner can do

In App Store Connect:

- Accept Apple's agreements, and make the app record: iOS, the name Eido, the bundle id `dev.eido.Eido`.
- Add yourself as an internal tester in TestFlight.
- For the App Store: paste `store/listing.md`, upload the six pictures named `store-` from the `iphone-pictures-copy` artifact of the `ios` workflow, and answer the questions on privacy, age rating, content rights, price, countries and trader status. The answers for the age rating are in the listing. The privacy and help pages (`docs/privacy.md`, `docs/support.md`) have to be on `main`, since the listing and the app link to them there.
- For App Review: paste `store/review-notes.md`, attach the filmed video, give a contact, and ask Apple to approve the demo mode before you submit.

In the Apple developer account: make the APNs key. Its `.p8` file can be downloaded once.

## Test

```bash
xcodebuild test -project Eido.xcodeproj -scheme Eido -only-testing:EidoTests \
  -destination 'platform=iOS Simulator,name=iPhone 17' CODE_SIGN_IDENTITY=-
```

`CODE_SIGN_IDENTITY=-` signs ad hoc, which the simulator needs for the Keychain. Without `-only-testing` it also runs `EidoUITests`, which walks through the demo and takes much longer: `PictureTests` keeps a picture of each main screen in light, dark and large text, each in a walk of its own (the dark one sets the app's own look, so whether the app follows the iPhone's dark setting is for a real iPhone to show), `CopyPictureTests` does the same for the copy, `StorePictureTests` makes the App Store pictures, and `AccessibilityTests` runs Apple's accessibility audit. CI runs them one test at a time with `scripts/ci-test.sh`, so one that is stuck costs only its own pictures, and starts the simulator over after a failure.

`.github/workflows/ios.yml` does all of it for every change here and keeps the pictures with the run, except the App Store pictures. The newest round is also on the branch `ios-pictures`, which holds pictures of the demo and nothing else, and is never merged. Those it makes on `main`, and for a pull request with the label `store pictures`. The build is not part of `pnpm verify`.

The simulator has no Secure Enclave and no Face ID. The tests use a software key, a fake gate that verifies signatures the way the gate does, and a fake recogniser and synthesizer. Real Face ID, a push, the cover in the app switcher and a spoken exchange can only be checked on an iPhone (#1181, `infra/device-smoke.md`).

## What it does

- **Cards.** A shortcut, the Everything list or a plain phrase ("what's waiting") opens a card without asking the model. `Things/Thing.swift` is the list of them, with the web app's names, groups, order and phrases. Folders, collections, Messages, password managers, Proton Drive and AI models are in the web app only. Some cards also open over the chat at full size. A long list shows five rows in the chat and all of them there.
- **Ask.** Type a question and watch the answer being written (`Accept: text/event-stream` on `POST /api/core/ask`). What the search found shows before the first word. The text is provisional: core checks the finished answer and sends it last, with its citations, coverage and counts, and it replaces the text. A chat reply (`route: "chat"`) shows only its text, because core searched nothing. Where eido names one of its own cards, the name opens that card; nothing else in an answer is a link.
- **Stop and retry.** Stop ends the question on the Mac too (`POST /api/core/ask/stop`, by the `askId` it was sent with) and leaves it in the chat, since a change it asked for may have been made by then. When no clear answer comes back, the app says that it may have gone through and opens What eido did. "Retry" is offered only when nothing can have changed, and sends the same `askId`.
- **Requests.** A question that asks for a change comes back with what was proposed, or with the one thing core has to know first, such as which list. The pick goes with your words to `POST /api/core/proposals`. A request that came to nothing can be kept as a to-do in your own words. "Propose this" under an answer sends a follow-up to `POST /api/core/intents`. Proposing never approves.
- **Approvals.** A proposal is shown in full, as the message, event or change it is, and is approved, turned down or edited. Two to ten that the gate says go together can be approved at once (see Approving).
- **An AI outside eido is asked only after a yes.** The app reads which ones get something as the settings on the Mac are now (`GET /api/gate/access/outside`) and draws them under You and your accounts, each with what it gets. Before a typed question that could reach one the owner has said nothing about, `OutsideQuestion` asks, once for each, and the question stays in the box until then. Every question carries the ones that were agreed to (`outside` on `POST /api/core/ask`), also when there are none, and core asks no other. Under an answer, also a restored one, the chat says who read your items: an AI outside eido, or your Mac alone. Apple's model is left out of the list where `GET /api/core/ask/readers` says that Eido Helper isn't set up to reach it. So one that appeared a moment ago, or a list that could not be read, reaches nobody new. A spoken question never waits for this screen, and Siri's go to the Mac's own model alone.
- **Who gets what.** The access rules (ADR 0023) as a picture: pick a part of your life, a person or a topic, and see for each party how much it sees (a ring) and what it may change (dots). A row opens to its rule in a sentence, where you set how much, what is hidden and what may be done. The main dial is there too, and so is the list of new defaults (see Changing who gets what).
- **Beside the day:** alerts that stopped on this iPhone, new defaults for Claude that wait for an answer, and a password someone wrote down.
- **Everything else is a card too:** your day, bills and dates, replies you owe, documents, transactions, past chats, what eido did (with undo for one change or a whole run, stop, try again and settle), the text cleaner, connections, your profile, devices, look and alerts, recovery, setup, updates and health.
- **The demo.** "Try the demo" on the first screen opens the whole app on made-up data, answered inside the app by `Demo/DemoServer.swift`. It connects to nothing, says that it is a demo in the chat and at the top of everything opened over it at full size, every approval among them, and drops its data when you leave.
- **"Ask eido" in Siri and Shortcuts** speaks eido's answer to one question. It sends `readOnly: true` to `POST /api/core/voice/turn`, so a request to change something is answered in words only. The iPhone itself has to be unlocked, whatever an Apple Watch says, and the device key has to be there. Core is asked only after the gate's status (`GET /api/gate/passkey/status`) says that this iPhone's session is running. Otherwise, also when the gate can't be reached, the answer is "Open eido to sign in, then ask again." It asks for no Face ID of its own.

- **When the Mac is out of reach** the copy on this iPhone stands in for it, where the owner turned it on (see The copy on this iPhone). "Search my eido copy" in Siri and Shortcuts opens the app at a search through it. The app asks for Face ID first, and the shortcut gets nothing back.

A card whose routes an older eido does not have says that it could not be loaded, and the rest works.

After an unlock the chat reads the most recent thread back from core and goes on with it. Restored answers show their text only: core keeps no citations, counts or follow-ups with a stored turn. Signing in to a Google account opens Google's page in the browser, because Google allows no sign-in inside an app's own view, and ends in the web app.

Core takes the gate's `eido_web_session` cookie, which the app gets at sign-in, as the owner's assertion (ADR 0010, #1330), so nothing more has to be configured. Core asks the gate every few seconds whether the session still runs: signing out or removing this iPhone ends what the app can ask of core, a streamed answer included. If the gate can't be reached, core refuses.

## Recovery

For a lost or replaced iPhone when no other device is enrolled. Recovery only enrols a new Secure Enclave key; voice and a passphrase never unlock anything.

1. On the first screen tap Lost your devices? Recover, enter the server address and the recovery key, and tap Start recovery (`POST /api/gate/passkey/recover/start`). The gate starts a 24-hour delay and pushes a `recovery_started` alert to the enrolled devices.
2. The screen shows when the recovery started, when it is ready and when it ends (`GET /api/gate/passkey/status`). If the app is closed, enter the same address and key again: a recovery already pending is picked up, not restarted.
3. To cancel, use the Recovery card on any enrolled device. This screen cannot cancel; when it next checks the status (Check status, or on returning to the app) it says the recovery is no longer pending.
4. After the delay and before the window ends, tap Finish recovery with Face ID. The app makes a new Secure Enclave key and registers it (`POST /api/gate/passkey/recover/options`, then `.../recover/complete`). In one transaction the gate consumes the recovery key, stores the device key, starts the session and returns a new recovery key, which is shown once.

The gate answers every refusal (wrong, used or replaced key, too early, too late, cancelled) with the same 403, and the app says so in one message. A Face ID cancel or a refusal deletes the key the app just made.

## When the answer to a new key is lost

Enrolment and recovery both end with one POST that hands the gate the new key. From that moment the gate may know it, so the app deletes the key only on a refusal (a 4xx). After no answer, an unreadable one, or a 5xx it signs in with the key:

- The login works: the iPhone is set up. The answer that was lost may have held a recovery key (the gate makes one for its first device and at every recovery). The app then says that it is gone. The gate can't show it again and makes a new one only at a recovery, so the way out is a second device, or a code made on the Mac with `pnpm stack:gate enrol-code`.
- The login is refused: the gate answers an unknown key and an expired challenge alike, so the app reads the gate's status. When no device is set up, or the recovery still waits, the gate never took the key: the app deletes it and says that this iPhone was not set up. Otherwise the key stays.
- The gate can't be reached, or its status proves nothing: the key stays, also over a relaunch, and "Check again with Face ID" tries the login again. No new code is needed. A new code works too, and its key replaces this one. When that brings no recovery key, one may have been lost with the first answer, and the app says so.

## Session

- A session lasts as long as the gate says, 12 hours at most. The app locks itself when that time comes, with a timer while it is in front and before any request when it comes back, so an expired session is not readable off the network either.
- When the Mac can't be reached, the lock screen and the cover offer the copy on this iPhone. It opens with a Face ID of its own and opens no session.
- When the Mac has not answered 3 seconds after the app was opened, the lock screen comes and says that it waits. The answer still counts when it is there: a session that runs opens, unless you unlocked, locked or left the app meanwhile.
- When the app comes back from the background, the cover stays up until the gate says that the session still runs. Until then no card reads again and a tapped alert waits. If the gate gives no answer the app asks again every 2 seconds, and after 3 seconds the cover says that it waits for your Mac. What you were typing is still there afterwards. If the session ended, or this iPhone was removed, the app locks instead.
- "Lock eido" deletes the session's cookies before anything else, then asks the gate to end the session (`POST /api/gate/auth/logout`, which carries those cookies itself and stores none). `UserDefaults` remembers that you locked it, so a relaunch, a session the gate still has, or an answer that was on its way opens nothing: only a new signed login does. Siri gets no answer until then.
- The gate answers a login with an unknown key and one with an expired challenge with the same 403. One refusal keeps the key and asks to try again. The app forgets the key only when the gate's status says that no device is set up. After a second refused login in a row it offers to set this iPhone up again, and the key stays until a new one is made: an eido that is older than the app can refuse a good key too.

## Voice

- Tap Talk beside the question box. The app asks for speech recognition and the microphone the first time. If either is denied it says so, with an Open Settings button. Without a microphone, or while a call has it, it says that too.
- Recognition is on the device only: every request sets `requiresOnDeviceRecognition`, so audio never goes to Apple's servers. A language with no on-device model gets a plain message instead of listening.
- A pause of 1.5 seconds ends the question. It goes to the same Ask call as a typed one, marked `spoken: true`, and shows in the chat. Core asks no AI outside eido for a spoken question, whatever the access rules open (ADR 0012), because an answer read aloud has no place to say who read an item. The checked answer is spoken once it is there; citation tags, sources and figures stay on screen and are not read out.
- After the answer the app listens again until you tap Stop. Two minutes of silence, a phone call, or leaving the app also end the loop and release the microphone.
- Speaking over the answer stops it and starts the next question. That needs the echo canceller (voice processing), which keeps the app's own voice out of what it hears. Where it can't be turned on, the app listens only after the answer has ended.
- No spoken word signs, approves or confirms anything. A typed request may run by itself where your rules allow that; one you spoke never does, because core sees `spoken: true` and leaves every change that comes of it waiting for a press, with Face ID wherever the gate asks for a signature. Text you dictate with the iOS keyboard counts as typed for this, because iOS does not tell the app.
- Audio and transcripts stay in memory. Nothing in the voice code writes to disk or to a log (`DeviceSpeechTests` scans it), and the transcript is dropped when the turn ends.

## Security model

- The device key is a P-256 key in the Secure Enclave (`kSecAttrTokenIDSecureEnclave`) with access control `.privateKeyUsage` and `.biometryCurrentSet`, available only with a passcode set and only on this device. Every signature uses a fresh `LAContext`, so each one prompts for Face ID.
- When Face ID is re-enrolled the system deletes the key. The app notices, says so and goes back to enrolment, which needs a new code. Deleting the app is no way to delete the key: iOS usually keeps it, for this app and Face ID only, and the next enrolment replaces it.
- There is no software-key fallback. A device without a Secure Enclave and Face ID (the simulator) cannot enrol and says so.
- The session is the gate's cookie pair, kept by `URLSession` in the system cookie storage. The app sends no bearer token. It reads the cookies only to sign out with them after it has deleted them. The system keeps them in the app's `Library` folder, which iOS backs up, so a backup of the iPhone may hold them until their session ends.
- No redirect is followed. A 3xx is a failed request, so a server can't turn a harmless request into an approval or send it to another host.
- `UserDefaults` holds the server address, whether the device is enrolled, why it is not (revoked, key lost, or an answer that was lost), whether you locked the app, the light or dark look you chose, whether alerts were on here, which new defaults you put off, and your yes or no to each outside AI. None of it is secret.
- The chat and every card live in memory and are dropped when the session ends or the app locks: `Session` holds them, and one is made per unlock. Nothing read from the Mac is written to disk, with one exception: the copy on this iPhone (see The copy on this iPhone). It lies there sealed, only Face ID or Touch ID gives up the key that opens it, and the Mac makes it only when the owner allows it with a passkey. The app writes no logs. The Siri intent keeps nothing: it hands the answer to Siri or the shortcut that asked.
- Memories and routines are core's and the gate's own lists, read and changed over the routes the web uses (`/api/core/memories`, `/api/core/routines`, `/api/gate/routines`). A question is sent as typed only when every change in the message box was one character or a deletion (`TypedWords`); iOS does not say how text arrived, so a keyboard correction or suggestion counts as not typed. On the iPhone a routine is turned on, paused and deleted; its words are changed in eido on the Mac.
- The recovery key lives in memory on its own screen, until you confirm you stored it. The key typed for recovery stays in that screen's field; it is never stored, and the app keeps only the pending window's times.
- Custom keyboards are refused in the whole app (`PushAppDelegate`), so no other developer's keyboard sees what is typed.
- A recovery key and a restored text can't be selected, because the system's Copy sends what it takes to your other devices. Their Copy buttons, and the one of a reply, use a clipboard entry that stays on this iPhone and goes after 10 minutes.
- An open session and a recovery key are covered while the app is not in front, by a window above every sheet and card, except while Face ID asks about what is on screen. The setup and lock screens are covered only in the background, so that Face ID and a question for permission don't hide them. A screen recording or a mirrored screen shows what you see.

## Approving

The gate decides what an approval needs; the phone never lowers it.

1. `POST /api/gate/approvals/:id/nonce` returns the exact payload text, its hash and a single-use nonce.
2. `CheckedApproval` hashes the bytes it received, compares that with the gate's hash, and parses the same bytes with `StrictJSON`, which refuses a repeated key, so the text has one reading. The kind must be the one the gate named. Only a `CheckedApproval` can be drawn or signed.
3. `ApprovalContent` turns the payload into the screen. A field it does not know is shown as it is; a payload it cannot show in full has no Approve button. `ApprovalText` writes out what a screen would hide: characters with no shape ("[U+200B]"), line breaks inside a value of one line, long blank gaps ("[9 empty lines]"), and what is past the third mark or the twelfth part of one character. A long text shows its start and says how many characters are left. Whom it reaches stands right above the buttons and in the Face ID prompt.
   `ApprovalFacts` draws what the gate says beside the payload (`about`, `GateApprovalAbout`): the event an id names and all that its guests are sent, the emails, the reminder, and the gate's own notes and warnings, which stand above the buttons. It is what eido has now, not part of what is signed, and the screen says so. Approve stays off while the gate can't say which event a change or a cancellation is about, or which email would go to the trash. When the gate says something else of the same proposal, it has to be read again.
4. Face ID signs `SHA-256` of the canonical JSON `[payloadHash, intentId, nonce]`, computed on the phone. Several approved together sign `["eido.approval-batch.v1", [[payloadHash, intentId, nonce], ...]]`, in the order shown.
5. Where the gate answers `confirm: "tap"` (eido can undo it and nobody else is told), a press is enough and goes to `POST /api/gate/intents/tap` with the hash of the payload that was shown. Anything else, or no answer, asks for Face ID. The gate checks again and refuses a tap for a kind that needs a signature. Several that each need only a tap go together to the same route; when one of them needs more, all of them are signed.
   A value eido read in a document (`confirm.field`) goes the same way. Core keeps the answer before the gate closes the question, so the card is prepared again first, and nothing is sent when it is no longer the one on screen.

Approve, Edit, Turn down and Skip stay off for a second after another proposal comes on screen, so a second quick tap decides nothing unread. Install stays off as long after an update is offered or the offer changes, and Allow after a connection's new rules come up. A forward can be approved only once the email it passes on has loaded, and a second after that: it is eido's own copy from core, not part of the signed payload, and the screen says that it can't be checked against the one that is sent.

Clearing an inbox (`email.sort`) names its list of messages by hash, so who the mail is from is read from that list (`GET /api/gate/mail/sort/:id`, with more senders from `/senders`) and drawn under the payload. Approve stays off until it is there, and stays off when the gate's account of the groups, their counts or their changes is not the signed one.

A proposal says when it lapses. Those that lapsed lately stand folded under what waits, and "Propose again" (`POST /api/gate/approvals/:id/again`) asks the gate for a new proposal with the same change, which waits and is approved like any other. On an email that asks to hear its replies, the screen says when the owner's rules let less through than it asks (`repliesMost`); that sentence is not part of what is signed.

A decision is sent once. When no answer comes back, or a 5xx, the screen says that it may or may not have happened, and opens What eido did. Turning something down needs no Face ID. An edit is stored by the gate as a new proposal, which is shown again and approved like any other.

A change that was altered after it was approved never runs (ADR 0024). What eido did shows the approved copy beside what it became (`GET /api/gate/executions/:id/altered`). The gate matched that copy to the approval; the phone keeps none of its own, so the screen says that the Mac did it. The two are compared as they were stored and drawn through `ApprovalText`. "Send what I approved" ("Do what I approved" where nothing is sent) asks for a new proposal (`POST .../altered/resend`), which opens only when its payload hashes to what the gate says and is, byte for byte, the text on screen. It is read and signed like any other.

Changes to eido's own settings go through `ControlApproval`: the gate prepares, the phone checks that the prepared change is the one asked for and computes the challenge `["eido.control.v1", purpose, target, id, payloadHash, nonce]` itself, and Face ID signs it.

A connection's new rules are asked for by the hash the gate listed their changes with (`POST /connector-settings/:connector/repin`, `manifestHash`), since the rules themselves only come with the answer. The phone then hashes those rules itself, and signs only when that is the listed hash, every added line is in them and no removed one is. A change that is no longer the listed one (409 `stale`) is listed again. Where the Mac has no new rules that fit, there is nothing to allow and the card says so.

The app has no card for model routes, tool limits, Proton Drive folders or the password manager. A change to one of them that the chat proposes is a line that says to confirm it in eido on your Mac.

The three challenges are tested against `packages/schemas/vectors`, the same files the gate and the web app use.

## Changing who gets what

`Access/` reads `GET /api/gate/access` and changes the rules the way the web app does. The gate decides everything; the phone only asks.

- A change is first shown whole: every line that opens and every line that closes, what is let go with it, and who outside the Mac gets more. The button stands under the last line.
- Closing takes a press (`POST /access/close`), and the card says before it how many waiting changes that drops (`POST /access/close/drops`). When the gate finds that it opens something after all, it refuses, and the next press asks for Face ID.
- Opening anything is a signed control change over the whole new rules and the hash of those they replace (`POST /access/prepare`, then `.../complete`, target `access-rules`). The gate sends no text of what it hashed, so the phone writes the canonical text itself, from the rules on screen, and signs only over that.
- What a change opens is worked out on the phone, from the very rules it signs. For that `AccessDecide.swift` and `AccessWords.swift` are the shared `decide` and its words in Swift. They let nothing through. `packages/schemas/vectors/access-rules-vectors.json` holds them to the shared code: `apps/web/lib/access/vectors.test.ts` writes it and `AccessVectorTests` reads it.
- Rules that hold anything this version does not know, such as newer defaults, are not drawn or changed: the card asks for a newer app. A change made over rules that were changed elsewhere meanwhile is put aside.
- New rules, people and topics are made in the web app.

## Setup, updates and health

The steps, checks, words and buttons of these three cards come from the Mac. The app holds no list of its own, so a step added there shows here without a new app.

- **Set up eido** and **Is eido healthy** draw `GET /api/gate/setup`. A step shows what it lets eido or a company read or do beside its button, always. The Mac notices most steps by itself; the card reads again while one waits for that. What was done or left for later is written down on the Mac (`POST /api/gate/setup/records`), so the setup goes on where it stopped.
- A button opens another card, asks for a repair that is safe to run twice (`POST /api/gate/setup/repairs`), or has eido write a setting (`POST /api/gate/setup/settings`). For a repair, a setting, and for starting or restarting a part, the gate wants a Face ID match from the last five minutes. That one is signed as a sign-in and approves nothing.
- What only the Mac can do is shown with where to do it: a Terminal command, whole and with a copy button, or a pane of System Settings. A link opens only on https and at a site eido's own steps use; any other address is shown as text. For a card this app does not have, it says to open that in eido on the Mac. Secrets are typed on the Mac, never here.
- **Update eido** draws `GET /api/gate/update`. Install signs one offer: the exact version, the one it replaces, the offer and when it ends, under purpose `policy.set` and target `stack_update:install`. The app builds that from what is on screen and signs nothing else. It then follows the update. eido is away for about a minute of it, which the card says and does not call an error. If no answer to the approval came back, it says so and looks whether an update started. Only the Mac's answer says that it went in, went back or got stuck.
- The iPhone app itself updates through the App Store or TestFlight.

The backup and the record of every step come from `GET /api/gate/backup/status` and `GET /api/gate/audit/chain`, and the parts that run from `GET /api/gate/admin/stack`.

## The copy on this iPhone

`Pocket/` keeps an encrypted copy of what eido has indexed, so it can be read and searched while the Mac is out of reach, and takes drafts and decisions for when it is back. It is off until the owner turns it on: the iPhone asks with its own signature, and a passkey on the Mac allows it. The app talks only to the Mac, as ever. `Pocket` is what the screens in `Away/` use.

- **Three keys, each with a Face ID of its own.** The device key signs. The copy key opens the copy, and the draft key opens the outbox. The last two are P-256 key agreement keys in the Secure Enclave with `.biometryCurrentSet`, and no match is ever used for two of them. A key made for a Face ID that is no longer set up counts as gone.
- **At rest there are only sealed bytes,** in Application Support/Pocket, readable after the first unlock and in no backup. A ticket fetches them and opens none, so iOS can bring the copy up to date while the iPhone is locked (`PocketVisits`). It has no push for this.
- **What is opened lives in memory.** Each part is a SQLite file that is read with `sqlite3_deserialize`: read-only, checked page by page, and only when its schema is the one of the format to the letter. An authorizer refuses everything but the app's own reads. All of it is dropped when the app locks or leaves the screen, and the parts when iOS asks for memory.
- **It says how old it is, and closes** after the days the owner chose without the Mac, or when this iPhone's clock is behind the last time they met. A list older than the one opened last is refused.
- **A newer copy replaces the open one at once.** Parts that are no longer in it are deleted before anything new arrives.
- **Only the Mac ends a copy, or the owner here.** That is the end of its own ticket (`pocket_off`), or the gate saying that it is off or that another one is on. A session that is over, a refusal, a Mac that is busy or away, and a new Face ID erase nothing.
- **The outbox** (`PocketOutbox`) seals each draft and decision on its own. Writing asks for no Face ID, reading does. Turning the copy off leaves it alone. A new Face ID ends its key, and the app then says that what was in it is lost.
- **A yes given away from the Mac** is the same signature over the same checked payload as any other (see Approving), over a nonce that came with the copy. The gate checks it when it arrives, by its own clock. It runs once, or the entry says why it did not. Before anything is sent, the app shows the gate the newest row of its log that it has seen (`POST /api/gate/pocket/meet`). With it go the nonces of the approvals that were sent and got no answer. When the gate has started again since, it asks for that anew before it takes the next yes. A gate that no longer has that row runs from an older copy of its database, and gets no yes from before.
- **From the moment an entry leaves it can't be changed or taken back.** When its answer is lost the app asks by sending it again, which the Mac answers without doing it twice. With no Mac to ask, the entry says that it may have run.

## Wire format

The app builds the envelope a platform authenticator would, as ADR 0016 describes it: `authenticatorData` is `SHA-256(host) || 0x05 || 00 00 00 00`, and the key signs `authenticatorData || SHA-256(clientDataJSON)` with ECDSA P-256 SHA-256, in DER. Binary fields are unpadded base64url, and the public key is sent as SPKI DER. The type in `clientDataJSON` is `eido.device.create` at enrolment and recovery, `eido.device.login` to sign in and step up, and `eido.device.get` to approve something or change a setting. The gate refuses each type anywhere else: it picks a login's challenge, so a login signature must never pass for an approval.

The routes are in `GateClient`, `CoreClient` and the extensions beside each card.

What the owner sees of it:

- **It stands in for the Mac.** When the Mac does not answer, the lock screen, the cover and the chat offer the copy. It opens in a window of its own over the app, which stays under it as it was. Every page says how old it is. The app looks for the Mac every 5 seconds, and once it is there the window goes by itself, unless something in it is being read or written. Then it says that the Mac is back, with the way there.
- **Reading.** The first page has what waited, what is on today and each part of the owner's life, over a box that searches all of it. Results show month by month as they are found. What has not arrived yet, and what the rules leave on the Mac, is said where it is missing.
- **Writing and deciding.** A reply, an email, a to-do or an event goes to the outbox. What waited opens in the app's own approval screen: Approve signs on the iPhone and Turn down needs no Face ID. A value to confirm, and clearing mail, can only be turned down here, because only the Mac has the document and whose mail it is. Until the Mac has said so, nothing in the outbox reads as done or as not done (`PocketStateWords`).
- **Copy on this iPhone,** in Settings, asks for a copy, takes it into use, says how it stands and turns it off. It also opens the outbox.
- **In the demo** the copy is a real one, sealed with keys in memory (`DemoPocket`). "See it with your Mac away" makes the demo's Mac stop answering, and "Bring your Mac back" ends that.

## Push

- Unlocking asks for nothing. The app asks for permission to show alerts when you are back in the chat after you approved or turned down something, or when you tap Turn on alerts under Look and alerts, and only when the Mac says that it can send them (it answers 503 to a registration while it has no push key). Where alerts are allowed it registers for remote notifications and sends the hex token to `POST /api/gate/push/apns` with the device session. A new token is sent again; an unchanged one is not. A failed send is tried again the next time the session opens. If you decline alerts the app sends no token, so the gate has nothing to push to.
- A payload is accepted only when it has exactly the gate's shape: top-level keys `aps`, `category`, `id` and `v` (1), a category that `PushCategory` knows, and an `aps` dictionary with nothing beyond the category, `mutable-content` and a `loc-key` alert for the same category. Anything else is ignored: no banner, no tap handling. The payload carries no message text; the banner text comes from the app's own `Localizable.strings`.
- Tapping an alert about an approval asks the gate what waits (`GET /api/gate/approvals`) and opens the approval the push names by id, else the only one that waits, else the waiting list. With nothing waiting the app says so. The other alerts open What eido did, Connections, Recovery or Routines. A tap that arrives while the app is locked or still launching waits for the unlock, and one that brings the app back waits until the gate says that the session still runs.
- The Waiting for you shortcut counts what waits. The count is read when the session opens, when the app comes to the front, after a change, and when an approval push arrives while the app is in front. A push that arrives in the background is counted when the app next comes to the front, because the app has no background push mode. The count is in memory only and goes with the session; when the gate can't be reached it stays as it was.
- When the gate says that this device was revoked, when the key is lost, or when you remove this iPhone from eido, the app first forgets the key, the session and its cookies, unregisters and clears its delivered notifications. Only then does it ask the gate to drop its token (`POST /api/gate/push/apns/remove`, body `{}`), with the cookies it had, so nothing waits for the network. The gate drops the tokens of a revoked device itself, and one that APNs reports as dead. A device that only locks keeps its token.
- The `aps-environment` entitlement is `development` in `Eido/Eido.entitlements`. Automatic signing swaps in `production` for a build sent to App Store Connect.
