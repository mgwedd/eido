# Eido for iPhone

A native SwiftUI app (iOS 18 and later, no third-party dependencies). It holds a Secure Enclave key that the gate knows as a device credential (ADR 0016), signs in with Face ID, and asks Eido questions. Approvals, Today, Queue, Activity and Settings open in the web app, which signs approvals.

What is in this version:

- Enrolment with the one-time code from the Mac, and the recovery key screen for the gate's first device.
- Unlock with Face ID. Every signature asks for a fresh Face ID match.
- Typed Ask: send a question, read the answer with its citations, search coverage and counts, and search past conversations.
- Voice Ask: tap Talk, ask out loud, hear the answer, and keep talking hands-free until you tap Stop (see Voice).
- Today, Queue, Activity and Settings open the web app in Safari.

Left out on purpose: follow-up proposals, the queue badge, push notifications and the recovery flow. None of them exist behind a control.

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

## Voice

- Tap Talk in the Ask composer. The app asks for speech-recognition and microphone permission the first time. If either is denied the Ask screen says so and has an Open Settings button.
- Recognition is on the device only: every request sets `requiresOnDeviceRecognition`, so audio never goes to Apple's servers. A language with no on-device model gets a plain message instead of listening.
- A pause of 1.5 seconds ends the question. It goes to the same Ask call as a typed question and shows in the thread. Core answers in one piece, so the whole answer is spoken once it arrives; citation tags, sources and figures stay on screen and are not read out.
- After the answer the app listens again until you tap Stop. Speaking over the answer stops it at once and starts the next question. Two minutes of silence, a phone call, or leaving the app also end the loop and release the microphone.
- Voice never approves a write. What you say is only ever a question for Ask: no spoken word signs, approves or confirms anything. The app has no proposal screen yet (see Left out), so an approval stays on the web app's passkey step.
- Audio and transcripts stay in memory. Nothing in the voice code writes to disk or to a log (`DeviceSpeechTests` scans it), and the transcript is dropped when the turn ends.
- The echo canceller (voice processing) keeps the app's own voice out of what it hears; whether barge-in works well on the speaker can only be checked on an iPhone (#1181).

## Security model

- The device key is a P-256 key in the Secure Enclave (`kSecAttrTokenIDSecureEnclave`) with access control `.privateKeyUsage` and `.biometryCurrentSet`, available only with a passcode set and only on this device. Every signature uses a fresh `LAContext`, so each one prompts for Face ID.
- When Face ID is re-enrolled the system deletes the key. The app notices and sends you back to enrolment with a message saying so; re-enrol this device from the Mac.
- There is no software-key fallback. A device without a Secure Enclave and Face ID (the simulator) cannot enrol and says so.
- The session is the gate's cookie pair, kept by `URLSession` in the system cookie storage. The app sends no bearer token and reads no token.
- `UserDefaults` holds the server address, whether the device is enrolled, and why it is not (revoked or key lost). None of it is secret.
- The Ask thread lives in memory and is dropped when the session ends or the app locks. Nothing is written to disk and the app writes no logs, so no question, answer or search text is logged.
- The recovery key lives in memory on its own screen, until you confirm you stored it.

## Wire format

The app builds the same envelope a platform authenticator would. Binary fields are unpadded base64url.

- `authenticatorData` is `SHA-256(rpId) || 0x05 || 00 00 00 00`. The rpId is the host.
- `clientDataJSON` is `{"type","challenge","origin"}` with type `eido.device.create` at enrolment and `eido.device.get` after.
- The signature is DER ECDSA P-256 SHA-256 over `authenticatorData || SHA-256(clientDataJSON)`.
- The credential id is `base64url(SHA-256(SPKI DER))`, and the public key is sent as SPKI DER.

Routes used: `POST /api/gate/passkey/enroll/options`, `POST /api/gate/device/enroll`, `POST /api/gate/auth/login/options`, `POST /api/gate/auth/login`, `GET /api/gate/passkey/status`, `POST /api/core/ask`, `GET /api/core/conversations/search` and `GET /api/core/conversations/:id`.

## Limits

- Ask is not streamed. Core answers `POST /api/core/ask` in one JSON response, so a question shows "Reading your mail…" and the whole answer appears when it arrives; a spoken answer starts then too. Streaming needs a core change.
- Core has no conversation list route, so the Ask thread is not restored after the app locks. Past answers are reachable through search.
- Core asserts the owner role from the web app's role cookie (ADR 0010). The app signs in through the gate only, so Ask works when core runs in single-owner mode (no `EIDO_CORE_ROLE_PUBLIC_KEY`). With a role key set, core refuses the app's requests until the app can obtain a role assertion; the app then shows the refusal and checks the gate session.
- Safari has its own cookies. A screen opened in the web app asks for a passkey sign-in there.
- The Swift build is not part of `pnpm verify` or CI, which have no Xcode step. Run the `xcodebuild test` command above before changing this app.
- The simulator has no Secure Enclave and no Face ID. Tests cover the flow with a software key and a fake gate that verifies signatures the way the gate does. Enrolment and unlock with real Face ID, and a spoken exchange (microphone, on-device recognition, barge-in over the speaker), can only be checked on an iPhone (#1181). Tests cover the voice loop with a fake recogniser and synthesizer.
