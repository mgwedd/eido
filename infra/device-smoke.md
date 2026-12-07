# iPhone and Mac smoke test

A manual end-to-end run of the MVP loop: the stack on the Mac, the PWA on an
iPhone over the tailnet. Run it after a change to auth, the gate, push or the
stack, and before a dogfood week (#41). Use test mail accounts, never real
ones. When a step fails, open a `bug` issue with the step number, what you saw
and the matching log lines from `~/Library/Logs/eido-dev`.

Setup follows the one-command flow in `infra/README.md` (#648), then the first
passkey, then the Admin pages (#646) for the model, the connectors and the
doctor checks. The Mac needs a terminal for two steps only: bootstrap and
passkey revocation. Everything else happens on the phone.

Where a step is only a phone route, the route is spelled out: the phone tab
bar is Today, Queue, Ask, Ledger and Activity. Connectors, Settings, Profile
and Admin are reached from Today, and Admin from Settings.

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
7. Choose the model. From Today open Settings, then the Admin row, then the
   Model tab, and sign the step-up prompt with Face ID (Admin shows "Elevated
   for 5 minutes" afterwards). Choose a profile, tap "Fetch" to download it,
   then "Use". Pass: the profile shows the "Active" badge. Ask and reply
   drafting need an active model (`infra/llama-server.md`). The Status tab
   lists the doctor checks: pass when every check is OK, and each failing one
   shows a "Fix:" line.

## Connect the test accounts (once)

8. Connect one test mail account.
   1. Pin it. From Today open Connectors (`/connectors`). A new connector
      shows a "Not pinned" badge; tap "Review and pin" and sign with Face ID.
   2. Connect it. In Admin, Connectors (`/admin/connectors`), tap "Connect
      with Google" on the Gmail card and approve in Google. Gmail needs both
      the `gmail` and the `gmail-read` connectors; the `drive` card works the
      same way. For Proton Mail, enter the Bridge password and tap "Seal and
      connect". The Google redirect URI and the Proton Bridge setup are in
      `infra/connectors.md`.

   Pass: the Admin card badge reads "Connected" and `/connectors` shows
   "Healthy" with a "Last sync" time. That time is the last successful probe,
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

9. **Ask:** open Ask, type "What did the test sender ask?" in "Your question"
   and tap "Send question". Pass: the "Answer" card describes the email and
   the "Sources" card lists it by title and source. Sources are not links; open
   Documents from Today to read the message. A message with phishing signals
   shows a "Possible phishing" chip.
10. **Draft:** open Ledger, then "Replies owed", find the first thread and tap
    "Draft reply". Pass: the button shows "Drafting…" and then a "Draft saved"
    link to Activity, and a new card appears in Queue.
11. **Approve:** open Queue and tap "Approve" on that card, confirming with
    Face ID. Pass: the card status says "Approved", the Activity page lists
    the approval and the execution with a hash, and a draft appears in the
    Drafts folder of the test mail account. An approved `email.draft` creates a
    draft; it does not send anything, so no reply reaches the other address.
12. **Reject:** repeat step 10 on the second thread (a thread holds one live
    draft at a time), then in Queue tap "Reject" and then "Skip" on "Why? You
    can skip this.". Pass: the status says "Rejected", Activity lists the
    entry, and no new draft appears in the Drafts folder.
13. **Push:** open Today, then Settings, then Notifications, and switch on
    "Push on this device". It needs the app opened from the Home Screen icon
    (otherwise the status reads "Add to Home Screen first"). Pass: the status
    reads "Subscribed". Open Ledger, then "Replies owed", tap "Draft reply" on
    the third thread and lock the phone at once. The draft is made on the Mac,
    so the approval card is created while the phone is locked. Pass: a
    notification arrives; tapping it opens `/queue`. Notifications carry only
    a count of waiting cards. Reject that card afterwards as in step 12.

## Teardown

14. Sign out on the phone. From Today open Profile and tap "Sign out". Pass:
    opening `/queue` sends you to `/unlock`.
15. Revoke the test passkey on the Mac. `pnpm stack:gate passkeys` lists them
    as `<fingerprint>  enrolled <time>  active`; Settings, "Devices and
    passkeys" on the phone shows the same short fingerprint next to the "This
    device" badge. Revoke with at least the first 8 hex characters:

    ```bash
    pnpm stack:gate passkeys revoke <fingerprint>
    ```

    It prints `Revoked <fingerprint>. That phone is signed out.` Pass: reload
    the app on the phone, it shows "This passkey was revoked. Re-enrol this
    device from the Mac." with no unlock button, and the Mac list now shows the
    entry as `revoked`.

16. Run `pnpm stack:stop` if the stack is not needed.

## Not in the app

The app has no page for the first passkey or for revoking one. Both are Mac
commands: the enrolment code (#78, `pnpm stack:gate enrol-code`) and the
revoke (#419, `pnpm stack:gate passkeys revoke`). Settings, "Devices and
passkeys" is read-only. Admin, Devices can issue an enrolment code for a
further phone, but only with an existing passkey, so the first code comes from
bootstrap.
