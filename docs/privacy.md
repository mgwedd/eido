# Privacy: Eido for iPhone

Eido for iPhone is the phone side of eido, an assistant that runs on your own Mac. This page says what the app does with your information.

Last changed: December 25, 2026. The developer is Michael Wedd, Astrea Labs LLC. Questions and requests: <https://github.com/mgwedd/eido/issues>.

## The short version

- The app talks to one server: your Mac, at the address you enter when you set it up. Eido puts that address on your private Tailscale network, not on the public internet.
- The developer runs no server for eido, and the app sends the developer nothing.
- The app has no analytics, no ads, no tracking and no third-party code.

## What stays on your iPhone

- **Settings:** your Mac's address, whether the app is set up (and, if not, why), whether you locked it, whether you chose the light or dark look, and which outside AIs you said yes or no to. They stay until you change them, remove this iPhone from eido or delete the app.
- **A key**, made in the Secure Enclave. It never leaves the iPhone, and each use needs Face ID or Touch ID.
- **Session cookies** from your Mac, which last up to 12 hours. Locking eido deletes them. A backup of your iPhone may hold a copy of them and of the settings. The copy ends with the session, and works only for a device that can reach your Mac.

- **A copy of what eido knows**, only if you ask for it and allow it on your Mac with your passkey. Your rules on the Mac decide what comes along, and passwords and sign-in codes never do. It comes straight from your Mac and lies on the iPhone encrypted, in no backup. Only Face ID or Touch ID opens it, and it closes by itself after the days without your Mac that you chose. When you turn it off, on the iPhone or on the Mac, the iPhone erases it. If you turn it off on the Mac while the iPhone can't reach it, that happens when the two meet again.
- **What you write and approve while your Mac is away**, encrypted in the same way, until your Mac has it and you clear it. If you set up a new face or fingerprint before that, it can't be opened any more.

While the copy is open, what you read is in memory, and it goes when you leave the app. Everything else, such as your messages to eido, its answers, your calendar and your approvals, is held in memory only. It is gone when you lock eido, when the app closes, or when your session ends, even without a network. If the app is asleep at that moment, it goes as soon as the app wakes. The app writes no logs, and it covers its screen in the app switcher. When you come back to the app, the cover stays until your Mac says that your session still runs, so an iPhone you removed from eido shows nothing again, even without a network. What you ask in the chat, and the answers, are kept on your Mac.

A recovery key is shown once, held in memory until you say you stored it, and never written to the iPhone's storage.

Keyboards from other developers don't work in the app, so what you type goes only through the iPhone's own keyboard.

## Voice

When you tap Talk, your speech is turned into text on the iPhone. The audio is not sent anywhere, and the app does not store it. The text goes to your Mac, like a question you type.

If you ask through Siri or Shortcuts instead, Apple handles what you say under its own terms. Eido sends the question to your Mac and hands the answer back to Siri or your shortcut, so that it can be spoken. An answer can quote your mail, so the iPhone itself must be unlocked, also when you ask from an Apple Watch. Your Mac must also say that this iPhone's session still runs. If not, Siri tells you to open eido and sign in, and your question goes no further.

"Search my eido copy", in Siri and Shortcuts, only opens the app at that search. The app asks for Face ID or Touch ID first, and nothing it finds goes to Siri or your shortcut.

## Copying

Nothing is copied unless you copy it. There are two kinds of copies:

- **Ordinary:** a cleaned text, a command for Terminal on your Mac, or words you select yourself. These go to the iPhone's clipboard like any other copy, so Apple's Universal Clipboard may carry them to your other devices.
- **Private:** a text with your real details put back, a reply, or a recovery key. The buttons for these keep the copy on this iPhone and clear it after 10 minutes.

An app you paste into can read what you paste, whichever kind it is.

Cleaning happens on your Mac. The app sends your text there and keeps it only in memory. Your Mac keeps the way back, the stand-ins with the details they replace, for 1, 7 or 30 days, or not at all, as you choose.

## Notifications

If you allow notifications, the app gives your Mac this iPhone's notification token. Your Mac sends alerts through Apple's push service. An alert carries only its kind, such as "an approval is waiting", and an id. It never carries names, subjects or other content.

## Outside AI

eido answers on your Mac, with a model that runs there. Another company's AI, such as Anthropic, OpenAI, Google Gemini or Proton Lumo, gets something only if you turned it on in eido on the Mac. Your Mac, not the app, then sends it what your settings there allow, and never a password or a sign-in code.

- **You see it.** You and your accounts, in the app, names each one and shows what it gets: the question you type, and how much of your mail, calendar and the rest.
- **You are asked first.** Before the first question you type that could reach one, the app asks for your yes. If you say no, your questions from this iPhone stay on your Mac.
- **You can take it back.** Change your answer in the same place at any time. It holds from the next question on. What such an AI got before is with that company, under its own privacy terms.

A question you speak never waits for this. It reaches only an AI that you said yes to before. A question asked through Siri or Shortcuts reaches none.

An AI that eido does not ask, but that comes to eido by itself, such as Claude when you connected it, is shown in the same place. You turn it off on the Mac.

## Other outside services

Your Mac connects to the accounts you add to eido.

Some buttons open a website in your browser, such as Google's sign-in page or a page that a setup step needs. That site's own privacy rules hold there.

Apple may share crash reports with the developer if you turned on sharing with app developers in your iPhone's settings. That is Apple's feature, and you can turn it off there.

## The demo

"Try the demo" uses made-up data inside the app. It connects to nothing, and the data is dropped when you leave. Only the links to this page and to the help page open your browser.

## Removing the app

1. In the app, tap Everything, then Passkeys and devices, then Remove this iPhone. Your Mac stops accepting the key and sending alerts, and the app at once deletes its key and forgets your Mac. If this iPhone is the only device, or you no longer have it, revoke it on the Mac instead.
2. Delete the app from the iPhone. If you skip the first step, iOS usually keeps the key on the iPhone, where only this app can use it, with Face ID or Touch ID, and your Mac goes on accepting it until you revoke it there.

What eido keeps on your Mac stays there until you remove it from the Mac.

## Your data, and taking a yes back

The developer holds nothing of yours, so there is nothing for them to hand over or delete. What eido knows is on your Mac, and you delete it there. In iPhone Settings, under Eido, you can take back the microphone, speech recognition, notifications and the local network at any time.

## Questions

[Help with Eido for iPhone](support.md) answers the most common questions. For anything else, open an issue at <https://github.com/mgwedd/eido/issues>. Issues are public, so leave private details out.
