# App Store listing

What App Store Connect asks for, ready to paste. Character limits are Apple's. A place written `[[OWNER: ...]]` is the owner's to fill in; `scripts/store-ready.sh` lists what is left. TestFlight does not wait for it, the App Store does.

**Name** (30): Eido

**Subtitle** (30): Your assistant, on your Mac

**Promotional text** (170):

> See your day, answer what waits and approve what goes out, with your face or fingerprint. Eido runs on your own Mac, and this is its place on your iPhone.

**Description** (4000):

> Eido for iPhone needs a Mac that runs eido. Get eido for the Mac, with a guide to setting it up, at [[OWNER: address of the page where people download eido for the Mac]]. Without a Mac you can look around in the demo, on made-up data.
>
> Eido is an assistant that lives on your own Mac. It reads the mail, calendar, to-dos and files you connect to it there, and helps you keep up with them. This app is the iPhone side.
>
> ONE CHAT
> Ask a question and get an answer that names its sources. Tap a shortcut, or type "what's waiting", and that part of eido opens as a card in the chat.
>
> YOUR DAY
> Your events on one line, where two of them overlap, what is due, and who is waiting for a reply.
>
> YOU SEE IT BEFORE IT GOES
> When eido wants to send an email or invite someone, you see exactly what it will do: who gets it, every word, where it falls in your day. Change it, turn it down, or approve it with Face ID or Touch ID. An email waits for you, unless a rule you signed on your Mac lets it go to someone you already approved. Small things you ask for, such as a to-do or an event with no guests, can go straight in where your rules on your Mac allow it.
>
> CLEAN BEFORE YOU SHARE
> Paste a text and slide the dial. Names, numbers and addresses turn into stand-ins, so you can ask another service about it. Paste the answer back and the real details return.
>
> WHEN YOUR MAC IS AWAY
> Ask for a copy on your iPhone, allow it on your Mac, and read and search it on a plane. Only your face or fingerprint opens it. What you write or approve there waits, and your Mac does it when it is back.
>
> ASK OUT LOUD
> Tap Talk and speak. Your speech is turned into text on the iPhone. Nothing you say ever approves anything.
>
> WHAT EIDO DID
> A plain record of every change, with undo where undo is possible.
>
> PRIVATE BY DESIGN
> The app talks to your Mac and to nothing of ours. No account with us, no ads, no tracking, no analytics. Eido answers on your Mac. If you turn on another company's AI there, the app shows what it gets, and asks you before a question you type can reach it.
>
> YOU NEED
>
> - A Mac running eido.
> - Tailscale, or another private network, so that your iPhone can reach the Mac.
> - An iPhone with a passcode, and Face ID or Touch ID turned on. Eido signs you in with it.

**Keywords** (100): `private,local,calendar,email,tasks,approve,self-hosted,chat,voice,redact,planner,inbox,bills,agent`

**Category**: Productivity. **Price**: free, nothing sold in the app.

**Copyright**: 2026 Michael Wedd, Astrea Labs LLC

**Support URL**: https://github.com/mgwedd/eido/blob/main/docs/support.md

**Support email**: [[OWNER: an address people can write to]]. Apple wants a way to reach a person at the support URL, so it goes into `docs/support.md` and `docs/privacy.md` too, before the app is submitted.

**Privacy policy URL**: https://github.com/mgwedd/eido/blob/main/docs/privacy.md

**App privacy**: Data Not Collected.

**Screenshots**: six, made from the demo by `EidoUITests/StorePictureTests` at 1320 x 2868, the size of the largest iPhone. They are the pictures named `store-` in the `iphone-pictures-copy` artifact of the `ios` workflow. App Store Connect scales them for smaller iPhones.

## Age rating

The questions as App Store Connect asks them since September 2026, with the answers that fit this version. The rating comes out at 4+, or higher with the last row.

| Question                                                              | Answer         | Why                                                                                                              |
| --------------------------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------- |
| Parental controls, age assurance                                      | No             | There are none.                                                                                                  |
| Unrestricted web access                                               | No             | No web page opens in the app. A few links open in the browser.                                                   |
| User-generated content                                                | No             | Nothing is shared with other people who use the app.                                                             |
| Social media, and social media turned off under 13                    | No             | There is no feed.                                                                                                |
| Messaging and chat                                                    | No             | The chat is with the owner's own assistant. An email they approve goes out from their own account, on their Mac. |
| Shared location                                                       | No             | The app does not ask for a location.                                                                             |
| Advertising                                                           | No             |                                                                                                                  |
| Profanity, horror, alcohol, tobacco or drugs                          | None           | The app comes with no such content.                                                                              |
| Dating and relationships, a romantic companion                        | No             |                                                                                                                  |
| Medical or treatment information, health or wellness topics           | None, No       | The app gives no advice on either.                                                                               |
| Mature or suggestive themes, sexual content or nudity, graphic or not | None           |                                                                                                                  |
| Violence of any kind, guns or other weapons                           | None           |                                                                                                                  |
| Gambling, simulated gambling, contests, loot boxes                    | No, None       |                                                                                                                  |
| Age categories and override                                           | Not applicable | An answer can quote the owner's own mail and papers, whatever they hold. To allow for that, override to 13+.     |
