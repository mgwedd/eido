import { describe, expect, it } from "vitest"
import { mentionsSecret } from "./mask"

describe("mentionsSecret", () => {
  it.each([
    "What's the wifi password?",
    "Do you still have the PIN",
    "the alarm code, please",
    "DB_PASSWORD",
    "my pw for the forum",
    "a pass\u00ADphrase",
    "how do I log in",
    "the login for the cabin",
    "send me the API key",
    "the recovery phrase",
    "a private key",
    "your one-time pass",
    "a Cyrillic o in the passw\u043Erd",
    "the \u0440\u0456n for the alarm",
    "what opens the keypad?",
    "the combo for the shed",
    // Each language the finder knows, also inside a longer word.
    "Das WLAN-Passwort bitte",
    "die Passw\u00F6rter der Kinder",
    "Mein Kennwort ist weg",
    "het wachtwoord van de wifi",
    "le mot de passe du wifi",
    "la contrase\u00F1a del wifi",
    "a senha do wifi",
    "a palavra-passe do wifi",
    "la parola d'ordine del wifi",
    "\u043F\u0430\u0440\u043E\u043B\u044C \u043E\u0442 \u0432\u0430\u0439\u0444\u0430\u044F",
    "Wi-Fi\u7684\u5BC6\u7801\u662F\u4EC0\u4E48",
    "\u30D1\u30B9\u30EF\u30FC\u30C9\u3092\u6559\u3048\u3066",
    "\u6697\u8A3C\u756A\u53F7\u306F",
  ])("says so of %j", (text) => {
    expect(mentionsSecret(text)).toBe(true)
  })

  it.each([
    "",
    "Could we meet at ten?",
    "What is the dress code, and the zip code?",
    "The code review is on Monday",
    "We passed the pinned notice by the keyboard shop",
    "Der Pass ist wegen Schnee gesperrt",
    "Le mot de bienvenue est pour samedi",
    "La parola giusta per la torta",
    "Gr\u00FC\u00DFe, und bis Samstag im Garten",
    "\u0414\u043E \u0432\u0441\u0442\u0440\u0435\u0447\u0438 \u0432 \u0441\u0430\u0434\u0443",
  ])("does not of %j", (text) => {
    expect(mentionsSecret(text)).toBe(false)
  })

  it("reads a long hostile text in time", () => {
    const started = performance.now()
    for (const part of [
      "pas ",
      "recovery ",
      "verif",
      "one-",
      "wi-fi_",
      "mots de ",
      "passw",
    ])
      mentionsSecret(part.repeat(20_000))
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})
