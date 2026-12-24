# Privacy: Eido for iPhone

Eido for iPhone is the phone side of eido, an assistant that runs on your own Mac. This page says what the app does with your information.

## The short version

- The app talks to one server: your Mac, at the address you enter when you set it up. Eido puts that address on your private Tailscale network, not on the public internet.
- The developer runs no server for eido, and the app sends the developer nothing.
- The app has no analytics, no ads, no tracking and no third-party code.

## What stays on your iPhone

- **Settings:** your Mac's address, whether the app is set up (and, if it stopped being, why), and whether you chose the light or dark look.
- **A key**, made in the Secure Enclave. It never leaves the iPhone, and each use needs Face ID.
- **Session cookies** from your Mac, which last up to 12 hours.

Everything else, such as your messages to eido, its answers, your calendar and your approvals, is read from your Mac and held in memory only. It is gone when you lock eido, when your session ends or when the app closes. The app writes no logs. What you ask in the chat, and the answers, are kept on your Mac.

## Voice

When you tap Talk, your speech is turned into text on the iPhone. The audio is not sent anywhere, and the app does not store it. The text goes to your Mac, like a question you type.

If you ask through Siri instead, Apple handles what you say to Siri under its own terms. Eido then sends the question to your Mac.

## Copying

When you copy a cleaned text, it goes to the iPhone's clipboard, where the app you paste it into can read it. A text with your real details put back stays off your other devices, and is cleared after 10 minutes.

## Notifications

If you allow notifications, the app gives your Mac this iPhone's notification token. Your Mac sends alerts through Apple's push service. An alert carries only its kind, such as "an approval is waiting", and an id. It never carries names, subjects or other content.

## Outside services

Your Mac connects to the accounts you add to eido there. An outside AI model is used only if you turn one on in eido on the Mac. Your Mac, not the app, then sends it what your rules allow.

Apple may share crash reports with the developer if you turned on sharing with app developers in your iPhone's settings. That is Apple's feature, and you can turn it off there.

## The demo

"Try the demo" uses made-up data inside the app. It connects to nothing, and the data is dropped when you leave.

## Removing the app

1. In eido on your Mac, open Settings, then Devices and passkeys, and revoke this iPhone. Your Mac stops accepting its key and stops sending it alerts.
2. Delete the app from the iPhone.

What eido keeps on your Mac stays there until you remove it from the Mac.

## Questions

Open an issue at <https://github.com/mgwedd/eido/issues>. Issues are public, so leave private details out.
