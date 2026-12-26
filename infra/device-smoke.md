# iPhone and Mac smoke test

A manual end-to-end run of the MVP loop: the stack on the Mac, the PWA on an
iPhone over the tailnet, and what only a real iPhone proves of the native app.
Run it after a change to auth, the gate, push or the stack, and before a dogfood
week (#41). Use test mail accounts, never real ones. When a step fails, open a
`bug` issue with the step number, what you saw and the matching log lines from
`~/Library/Logs/eido-dev`.

Setup follows the one-command flow in `infra/README.md` (#648), then the first
passkey, then the AI model, Connections and "Is eido healthy" cards for the model, the
connectors and the doctor checks. The Mac needs a terminal for two steps only: bootstrap and
passkey revocation. Everything else happens on the phone.

The app is one chat. A step that says to open something means its chip above the
question box, or its row in Everything.

## Mac setup (once)

1. Check the prerequisites: `node infra/prereq/bin.ts`. It needs Node 24 or
   newer and makes `pnpm` runnable; when it fails it prints the one command to
   run.
2. Run `pnpm stack:bootstrap`. It installs dependencies and the pinned
   llama-server build, runs setup, starts the prod stack, registers the login
   agent and ends by printing a single-use enrolment code with the first-run
   page, `<serve url>/enroll`. Setup asks for the Keychain password, and for
   the push contact (`EIDO_PUSH_VAPID_SUBJECT`) and the Google client ids
   (`EIDO_GMAIL_CLIENT_ID`, `EIDO_GMAIL_READ_CLIENT_ID`, `EIDO_DRIVE_CLIENT_ID`,
   or one `EIDO_GOOGLE_CLIENT_ID` for all three). A Google connector whose id
   was left empty cannot be connected in step 8. The code expires after ten
   minutes, so do the iPhone steps next. Fix a failure with the command it
   prints.
   Pass: the command ends with `Enter the code on your phone at <serve
url>/enroll`. If a passkey already exists it prints instead that no
   first-run code is issued; use `pnpm stack:gate enrol-code` in step 5.
3. Run `pnpm stack:status`. Pass: gate, core and web answer and the serve
   routes are listed.

## iPhone setup (once)

4. Turn Tailscale on and open `https://<host>.ts.net:8443/` in Safari. Share,
   then Add to Home Screen, then launch Eido from the Home Screen icon.
   Pass: the app loads over the `*.ts.net` HTTPS address, redirects to
   `/unlock` or `/enroll` while no passkey exists, and opens from the icon
   without Safari's address bar. With Tailscale off, or on the Mac's LAN
   address, the page does not load: the stack binds only to `127.0.0.1`.
5. Enrol the passkey. Open `/enroll`, enter the code from step 2 in "One-time
   code from the Mac" and tap "Create passkey", then confirm with Face ID. If
   the code has expired or step 2 printed none, print one on the Mac:

   ```bash
   pnpm stack:gate enrol-code
   ```

   It prints `Enrolment code: <code>` and `Expires at <time>. It works once.`

   If Auth0 is set up (`docs/auth0-setup.md`), sign in with the emailed code
   first; without it the stack is passkey-only.

   Pass: a "Save your recovery key" card appears. Tap "Copy key" or "Save as
   file", tick "I saved this key somewhere safe", tap "Continue" (it stays
   disabled until the box is ticked), and the app opens. The card is shown
   once; Eido keeps no copy it can show again. Entering the same code again
   fails.

6. Lock and unlock. Open `/unlock` (or close the app and reopen it after the
   session ends) and tap "Unlock with Face ID". Pass: it returns to the page
   you came from. Cancelling the Face ID prompt shows "Face ID was cancelled.
   Eido is still locked." and the button works again.
7. Choose the model. Open "AI model", tap "Fetch" on a profile to download it,
   then "Use", and confirm with Face ID when asked. Pass: the profile reads "In
   use". Ask and reply drafting need a model in use (`infra/llama-server.md`).
   "Is eido healthy" lists the doctor checks: pass when every check is OK, and
   each failing one says how to fix it.

## Connect the test accounts (once)

8. Connect one test mail account.
   1. Connect it; the gate pins its reviewed manifest on the first connect. On
      the Connections card (`/?open=connections`), tap Gmail, then "Connect",
      and approve in Google. Gmail needs both the `gmail` and the `gmail-read`
      connectors; Drive works the same way. For Proton Mail, enter the Bridge password and tap "Seal and
      connect". The Google redirect URI and the Proton Bridge setup are in
      `infra/connectors.md`.

   Pass: the connector reads "Connected" and "Healthy" with a "Last sync" time. That time is the last successful probe,
   not proof the index is complete: the real check is step 9, and if Ask finds
   nothing, wait for a sync and retry.

   There is no Google Calendar connector. For a calendar use Proton Calendar
   (same Bridge flow) or Apple Calendar (`EIDO_APPLE_CALENDARS`,
   `infra/connectors.md`). Calendar is not part of the loop below.

## The loop

Before the loop, send the test account three emails from another address, each
containing a question (for example "Can you confirm Friday?"). The owed-reply
list only picks up a thread whose last message is from the other party and
asks something.

9. **Ask:** type "What did the test sender ask?" in the question box
   and tap "Send". Pass: the answer describes the email, and
   the line under it that counts the sources opens to its title and source.
10. **Draft:** open "Replies you owe", find the first thread and tap
    "Let eido draft it". Pass: the reply shows with "Not saved yet: it waits for
    you", and the draft appears in Waiting for you.
11. **Approve:** open Waiting for you and approve the draft. A draft tells
    nobody and can be undone, so it takes a tap and no Face ID (ADR 0023).
    Pass: What eido did lists
    the approval and the execution with a hash, and a draft appears in the
    Drafts folder of the test mail account. An approved `email.draft` creates a
    draft; it does not send anything, so no reply reaches the other address.
12. **Turn down:** repeat step 10 on the second thread (a thread holds one live
    draft at a time), then in Waiting for you tap "Turn down" and then "No
    reason". Pass: it says "Turned down", What eido did lists the entry, and no
    new draft appears in the Drafts folder.
13. **Push:** open "Look, alerts and shortcuts" and tap
    "Turn alerts on". It needs the app opened from the Home Screen icon
    (otherwise the status reads "Add to Home Screen first"). Pass: "Alerts on
    this device" reads "On". Open "Replies you owe", tap "Let eido draft it" on
    the third thread and lock the phone at once. The draft is made on the Mac,
    so the approval card is created while the phone is locked. Pass: a
    notification arrives; tapping it opens Waiting for you. Notifications carry only
    a count of waiting cards. Turn that draft down afterwards as in step 12.

## Eido for iPhone (the native app)

Put it on the iPhone as `apps/ios/README.md` says, with push set up for a build
from Xcode. The simulator has no Secure Enclave, no Face ID and no push, so
these are checked here only (#1181).

1. **Enrol.** Pass: Face ID asks, and the chat opens on My day.
2. **Lock.** Tap Everything, then "Lock eido", close the app and open it again.
   Pass: only Face ID opens it.
3. **Approve.** Have a test email to yourself wait, and approve it. Pass: Face ID
   names who gets it, and it arrives once with the text that was shown. Then
   approve an email draft. Pass: a tap is enough. Go back to the chat. Pass: the
   iPhone asks once whether eido may send notifications, and not before. Allow it.
4. **Cover.** Go to the app switcher from the chat, from a card at full size and
   from an approval. Pass: a plain cover shows in place of each, and Face ID
   while approving does not hide the approval. Come back to the app. Pass: the
   cover goes within a moment. Leave again, turn Tailscale off and come back.
   Pass: the cover stays and says that it waits for your Mac. It goes by itself
   once Tailscale is on, and a tap on it does nothing to what is under it.
5. **Talk.** Tap Talk, ask a question and speak over the answer. Pass: the answer
   stops, and your words become the next question. A phone call ends it. Tap Talk
   during a call. Pass: it says that the microphone isn't available.
6. **Push.** Lock the iPhone and let a draft be made. Pass: a notification with no
   content arrives, and a tap opens that approval after the unlock. Tap one too
   while the app is open in the background, and with the app closed.
7. **Face ID changed.** Reset Face ID in the iPhone's settings and set it up
   again. Pass: the app says so and asks for a new code.
8. **Siri.** With the app open once, say "Ask Eido" and a question. Pass: Siri
   speaks the answer. Lock the iPhone and ask from an unlocked Apple Watch, if
   you have one. Pass: no answer until the iPhone itself is unlocked. Then tap
   "Lock eido" and ask again. Pass: Siri says to open Eido and sign in.
9. **Remove.** In Passkeys and devices, tap "Remove this iPhone". Pass: the app is
   back at its setup screen, and the Mac lists the key as `revoked`.

## Teardown

14. Sign out on the phone. Open Everything and tap "Sign out". Pass:
    opening `/` sends you to `/unlock`.
15. Revoke the test passkey on the Mac. `pnpm stack:gate passkeys` lists them
    as `<fingerprint>  enrolled <time>  active`; "Passkeys and devices"
    on the phone shows the same short fingerprint next to the "This
    device" badge. Revoke with at least the first 8 hex characters:

    ```bash
    pnpm stack:gate passkeys revoke <fingerprint>
    ```

    It prints `Revoked <fingerprint>. That phone is signed out.` Pass: reload
    the app on the phone, it shows "This passkey was revoked. Re-enroll this
    device from the Mac." with no unlock button, and the Mac list now shows the
    entry as `revoked`.

16. Run `pnpm stack:stop` if the stack is not needed.

## Not in the app

The app has no page for the first passkey or for revoking the last one. Both
are Mac commands: the enrolment code (#78, `pnpm stack:gate enrol-code`) and
the revoke (#419, `pnpm stack:gate passkeys revoke`). "Passkeys and
devices" revokes any other, and can issue an enrolment code for a further phone, but only with an existing passkey, so the first code comes from
bootstrap.
