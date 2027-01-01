# Help with Eido for iPhone

Open an issue at <https://github.com/mgwedd/eido/issues>. Say which iPhone and which version of iOS you have, and what the app said. The app's version is under Everything, Look and alerts. Issues are public, so leave out names, passwords, codes and private mail.

## What do I need?

- A Mac that runs eido. Its [README](../README.md) says how to set it up.
- Tailscale, or another private network, on the Mac and on the iPhone.
- An iPhone with iOS 18 or later, a passcode, and Face ID or Touch ID turned on.

No Mac yet? "Try the demo" on the first screen shows the app on made-up data.

## How do I set up my iPhone?

1. Set up eido on the Mac first. At the end it shows an address, such as `https://your-mac.example.ts.net:8443`.
2. Connect the iPhone to the same Tailscale network.
3. On the Mac, open Passkeys and devices in eido and choose to add a device. It shows a one-time code that works for 10 minutes.
4. In the app, enter the address and the code.

## The app can't reach my Mac

- The Mac has to be on, awake and online, with eido running.
- Tailscale has to be connected on both. Open it on the iPhone and check.
- Check the address, with its number after the colon.
- On a private network of your own, look in iPhone Settings under Privacy & Security, Local Network, and turn on Eido.

## My code is not accepted

A code works once, for 10 minutes. Make a new one on the Mac.

## Face ID or Touch ID stopped working in eido

When you set up a new face or fingerprint, iOS deletes the app's key. That is on purpose. Set the iPhone up again with a new code from the Mac.

## Can I use eido when my Mac is off or out of reach?

Yes, with a copy on the iPhone. Open Everything, then Copy on this iPhone, and ask for one. Then allow it on your Mac with your passkey, and take it into use on the iPhone. When your Mac does not answer, the app offers the copy: you can read and search it, answer what waited, and write emails, to-dos and events. Nothing is sent or changed until your Mac is back.

## I lost my iPhone

On another device with eido, or on the Mac, open Passkeys and devices and remove the lost iPhone. If it was your only device, make a code on the Mac, or use the recovery key you stored: "Recover" is on the app's first screen.

## I get no alerts

Open Everything, then Look and alerts. It says whether the iPhone allows alerts and whether your Mac can send them.

## Does an outside AI see my questions?

Only if you turned one on in eido on the Mac and said yes on this iPhone. Open Everything, then You and your accounts, to see which there are and what each gets, and to change your answer. More is in [Privacy](privacy.md).

## How do I remove the app?

In the app open Everything, Passkeys and devices, and choose Remove this iPhone. Then delete the app. What eido keeps on your Mac stays there.
