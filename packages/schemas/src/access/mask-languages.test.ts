import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { holdsPassword, maskText } from "./mask"

const hiddenIn = (text: string) => {
  const parts = maskText(text, { hide: [], terms: {} })
  return {
    kinds: parts.flatMap((part) => ("hidden" in part ? [part.hidden] : [])),
    shown: parts
      .map((part) => ("text" in part ? part.text : "[hidden]"))
      .join(""),
  }
}
const WHOLE = /sunflower|marigold|Maple7Lantern|horse|staple|sesame|cherry/iu

describe("invariant: a password someone tells is hidden, whatever words they tell it in", () => {
  it.each([
    ["pw is sunflower", "pw is [hidden]"],
    ["wifi pass is sunflower", "wifi pass is [hidden]"],
    ["passwords are sunflower and marigold", "passwords are [hidden]"],
    ["sunflower is the password", "[hidden] is the password"],
    ["my password (sunflower)", "my password ([hidden])"],
    ["username sam, password sunflower", "username sam, password [hidden]"],
    [
      "my seed phrase is apple banana cherry orange",
      "my seed phrase is [hidden]",
    ],
    ["PIN ٤٨٢٩", "PIN [hidden]"],
    ["password is correct horse battery staple", "password is [hidden]"],
    ["Passcode = open sesame", "Passcode = [hidden]"],
    // Words that only say something of a password in another language, or start a longer one.
    ["The password is plus ultra", "The password is [hidden]"],
    ["Das Passwort ist nicht-morgen", "Das Passwort ist [hidden]"],
    ["La contraseña es fuerte.viento", "La contraseña es [hidden]"],
    ["Passwort: falsch", "Passwort: [hidden]"],
    // Greek, Arabic, Hebrew, Hindi and Thai
    ["ο κωδικός είναι sunflower22", "ο κωδικός είναι [hidden]"],
    ["كلمة المرور هي sunflower22", "كلمة المرور هي [hidden]"],
    ["הסיסמה היא sunflower22", "הסיסמה היא [hidden]"],
    ["पासवर्ड: sunflower22", "पासवर्ड: [hidden]"],
    ["รหัสผ่านคือ sunflower22", "รหัสผ่านคือ [hidden]"],
    // German
    ["Das Passwort ist Sonnenblume", "Das Passwort ist [hidden]"],
    [
      "Das WLAN-Kennwort für die Hütte lautet: Sonnenblume",
      "Das WLAN-Kennwort für die Hütte lautet: [hidden]",
    ],
    ["Passwort ist jetzt das rote Pferd", "Passwort ist jetzt [hidden]"],
    ["Passwort Maple7Lantern", "Passwort [hidden]"],
    ["Sonnenblume ist das Passwort", "[hidden] ist das Passwort"],
    // French
    [
      "Le mot de passe du wifi est tournesol",
      "Le mot de passe du wifi est [hidden]",
    ],
    ["Mot de passe : tournesol", "Mot de passe : [hidden]"],
    ["mot de passe « tournesol »", "mot de passe «[hidden]»"],
    // Spanish and Portuguese
    ["Contraseña: Maple7Lantern", "Contraseña: [hidden]"],
    ["la contrasena del wifi es girasol", "la contrasena del wifi es [hidden]"],
    ["La clave es girasol", "La clave es [hidden]"],
    ["A senha é girassol", "A senha é [hidden]"],
    ["a senha e girassol", "a senha e [hidden]"],
    // Italian
    ["La password è girasole", "La password è [hidden]"],
    ["La parola d'ordine è girasole", "La parola d'ordine è [hidden]"],
    // Dutch, Swedish, Danish and Norwegian
    ["wachtwoord is zonnebloem7", "wachtwoord is [hidden]"],
    ["Lösenordet är solros", "Lösenordet är [hidden]"],
    ["Adgangskoden er solsikke", "Adgangskoden er [hidden]"],
    ["Passordet er solsikke", "Passordet er [hidden]"],
    // Polish and Turkish
    ["Hasło: slonecznik7", "Hasło: [hidden]"],
    ["Hasło do wifi to słonecznik", "Hasło do wifi to [hidden]"],
    ["Wifi şifresi: ayçiçeği", "Wifi şifresi: [hidden]"],
    ["ŞİFRE = ayçiçeği", "ŞİFRE = [hidden]"],
    // Russian and Ukrainian
    ["Пароль: подсолнух", "Пароль: [hidden]"],
    ["пароль от вайфая - подсолнух", "пароль от вайфая - [hidden]"],
    ["Пароль це соняшник", "Пароль це [hidden]"],
    // Vietnamese
    ["Mật khẩu là hoahuongduong", "Mật khẩu là [hidden]"],
    ["mat khau wifi la hoahuongduong", "mat khau wifi la [hidden]"],
    // Chinese, Japanese and Korean
    ["密码是向日葵。明天见", "密码是[hidden]。明天见"],
    ["密码是芝麻", "密码是[hidden]"],
    ["WiFi密碼：向日葵", "WiFi密碼:[hidden]"],
    ["密码 Maple7Lantern", "密码 [hidden]"],
    ["密码是 correct horse battery staple", "密码是 [hidden]"],
    ["パスワードはひまわりです", "パスワードは[hidden]"],
    ["暗証番号:ひまわり", "暗証番号:[hidden]"],
    ["비밀번호는 sunflower7", "비밀번호는 [hidden]"],
    ["와이파이 비번은 해바라기예요", "와이파이 비번은 [hidden]"],
  ])("%s", (text, shown) => {
    expect(hiddenIn(text)).toEqual({ kinds: ["secret"], shown })
  })

  it.each(["密码是Maple7Lantern", "パスワードはsunflower7です"])(
    "%s",
    (text) => {
      const { kinds, shown } = hiddenIn(text)
      expect(new Set(kinds)).toEqual(new Set(["secret"]))
      expect(shown).not.toMatch(WHOLE)
    }
  )

  it.each([
    "the password is wrong",
    "The password isn’t working",
    "The wifi password is the same as before",
    "The mountain pass is closed",
    "The password (again) please",
    "Das Passwort ist falsch",
    "Das Passwort ist noch nicht da",
    "Der Passwortmanager ist toll",
    "Le mot de passe est incorrect",
    "Le mot de passe est trop court",
    "la contraseña es incorrecta",
    "La contraseña es la misma",
    "La clave es la paciencia",
    "A senha é a mesma",
    "La password è sbagliata",
    "Het wachtwoord is verlopen",
    "Lösenordet är fel",
    "Adgangskoden er ikke rigtig",
    "Hasło jest błędne",
    "Şifre yanlış",
    "Пароль неверный",
    "Пароль это не важно",
    "Mật khẩu là sai",
    "密码是错的",
    "密码是什么?",
    "パスワードは違います",
    "パスワードはメールで送りました",
    "비밀번호가 틀렸어요",
    "비밀번호는 뭐예요?",
  ])("but not what is only said of one: %s", (text) => {
    expect(hiddenIn(text)).toEqual({ kinds: [], shown: text })
  })
})

describe("the texts the reader keeps", () => {
  const corpus: unknown = JSON.parse(
    readFileSync(
      new URL(
        "../../../../fixtures/messages/one-time-codes.json",
        import.meta.url
      ),
      "utf8"
    )
  )
  const list: unknown =
    typeof corpus === "object" && corpus !== null
      ? Reflect.get(corpus, "kept")
      : undefined
  const kept = Array.isArray(list) ? list.map(String) : []
  const VALUE =
    /sunflower|open sesame|sonnenblume|girasol|tournesol|girassol|подсолнух|Maple7Lantern|Sonne24Blume/iu
  const told = kept.filter((text) => VALUE.test(text))

  it("tell a password in several languages", () => {
    expect(told).toEqual(
      expect.arrayContaining([
        "Das Passwort lautet: sonnenblume",
        "Пароль: подсолнух",
      ])
    )
  })

  it.each(told)("invariant: do not leave the Mac with it: %s", (text) => {
    const { kinds, shown } = hiddenIn(text)
    expect(new Set(kinds)).toEqual(new Set(["secret"]))
    expect(shown).not.toMatch(VALUE)
    expect(holdsPassword(text)).toBe(true)
  })

  it.each(
    kept.filter((text) =>
      /^(?:the password is (?:wrong|the same|not|still|:)|(?:das|le mot|la|a) .*(?:falsch|incorrect|mesma|sbagliata))/iu.test(
        text
      )
    )
  )("read on where they only speak of one: %s", (text) => {
    expect(hiddenIn(text).kinds).toEqual([])
  })
})
