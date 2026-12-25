# Proton Drive

eido can read and search folders you share with it from Proton Drive. It sees only those folders, and can change nothing in them. No Proton account is signed in. Design: [ADR 0022](adr/0022-proton-drive-shared-folders.md). It is off until you add a folder.

## 1. In Proton Drive

1. Pick the folder, or make one and move the files there. Everything in it, and in the folders under it, can be read.
2. Share it with a link. Leave the permission at view only: the gate refuses a link that lets people edit.
3. Add a password or an expiry date if you want one. When a link expires, eido stops reading the folder until you add a new one.

## 2. In eido

Open Proton Drive from Connections.

1. Give the folder a name, paste the whole link, and add its password if it has one.
2. Sign with your passkey. The part of the link after the `#` and the password go to the gate's vault.
3. Press "Show what eido sees" to see the files as a tree.

eido lists a new folder within five minutes, then every six hours. Text, Markdown, CSV, JSON, HTML, calendar, YAML, log and PDF files are searchable by what they say. Other files are found by name. It reads up to 2,000 items, and files up to 8 MiB.

## If the gate runs as its own user

Run the `host plane` plan again: it adds `drive-api.proton.me` to the hosts that user may reach. The content of files comes from storage hosts that Proton does not publish. If the gate's log has `proton_drive_unreachable`, add the host it names to `BASE_HOSTS` in `infra/host/egress.ts` and run the plan again.

## Turning it off

Remove the folder. That takes a tap, not your passkey. eido deletes the link and drops the files from search within five minutes. Then stop sharing the link in Proton Drive.
