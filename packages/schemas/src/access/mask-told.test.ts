import { describe, expect, it } from "vitest"
import { holdsPassword, maskText, maskedText } from "./mask"
import type { MaskOptions } from "./mask"

const mask = (text: string, options: Partial<MaskOptions> = {}) =>
  maskedText(maskText(text, { hide: [], terms: {}, ...options }))

/** The title and the text of one item, as a reader gets them. */
const item = (title: string, text: string) => {
  const parts = [{ text: title }, { text, under: title }]
  return [
    mask(title, { item: parts }),
    mask(text, { item: parts, under: title }),
  ]
}

const QUESTION = "What's the wifi password?"

describe("invariant: the answer to a question for a password is hidden", () => {
  it.each([
    [`${QUESTION}\nvelvetorchard`, `${QUESTION}\n[hidden]`],
    [
      `Dana: ${QUESTION}\nAda: velvetorchard`,
      `Dana: ${QUESTION}\nAda: [hidden]`,
    ],
    [
      `Owner: ${QUESTION}\nSam Ortiz: it's velvetorchard, have fun!`,
      `Owner: ${QUESTION}\nSam Ortiz: it's [hidden], have fun!`,
    ],
    [`${QUESTION} Sure! velvetorchard`, `${QUESTION} Sure! [hidden]`],
    [
      `${QUESTION}\n\nHi Ada, it's velvetorchard. Dana`,
      `${QUESTION}\n\nHi Ada, it's [hidden]. Dana`,
    ],
    [`${QUESTION} lantern copper meadow`, `${QUESTION} [hidden]`],
    [
      `${QUESTION} Thanks!\nAda: lantern copper meadow`,
      `${QUESTION} Thanks!\nAda: [hidden]`,
    ],
    [
      `${QUESTION} It's velvet orchard  See you at nine.`,
      `${QUESTION} It's [hidden]  See you at nine.`,
    ],
    [
      `${QUESTION} It's velvetorchard Bring: the bulbs`,
      `${QUESTION} It's [hidden] Bring: [hidden]`,
    ],
    [`${QUESTION} It's velvetorchard [M1].`, `${QUESTION} It's [hidden] [M1].`],
    [`${QUESTION}\nvelvetorchard [M1]`, `${QUESTION}\n[hidden] [M1]`],
    [
      `${QUESTION} It's velvetorchard Bring the bulbs`,
      `${QUESTION} It's [hidden] Bring the bulbs`,
    ],
    [
      `${QUESTION} It's velvetorchard for the guests`,
      `${QUESTION} It's [hidden] for the guests`,
    ],
    [
      "Gate code?\nIt's 4829. See you there",
      "Gate code?\nIt's [hidden]. See you there",
    ],
    [
      "What's the code for the side gate?\n4829 opens the side gate",
      "What's the code for the side gate?\n[hidden] opens the side gate",
    ],
    [
      "Do you have the alarm code?\nAda: 482",
      "Do you have the alarm code?\nAda: [hidden]",
    ],
    [`> ${QUESTION}\nVelvetorchard`, `> ${QUESTION}\n[hidden]`],
    [
      `velvetorchard\n\nOn Mon, Ada wrote:\n> ${QUESTION}`,
      `[hidden]\n\nOn Mon, Ada wrote:\n> ${QUESTION}`,
    ],
    [
      `Hi Ada,\n\nIt's velvetorchard, have fun!\n\nDana\n\nOn Mon, Ada wrote:\n\nHi. ${QUESTION}`,
      `Hi Ada,\n\nIt's [hidden], have fun!\n\nDana\n\nOn Mon, Ada wrote:\n\nHi. ${QUESTION}`,
    ],
    ["4829\n> What's the gate code?", "[hidden]\n> What's the gate code?"],
  ])("%j", (text, shown) => {
    expect(mask(text)).toBe(shown)
  })

  it("under a title that asks", () => {
    expect(item(QUESTION, "it's velvetorchard, have fun!")).toEqual([
      QUESTION,
      "it's [hidden], have fun!",
    ])
  })

  it.each([
    `${QUESTION} No idea, sorry.`,
    `${QUESTION}\nAda: on the fridge`,
    `${QUESTION}\nLet me check`,
    `${QUESTION}\n\nThanks,\nDana`,
    `${QUESTION}\n\nDana`,
    `${QUESTION} Dana, do you know?`,
    `${QUESTION} It's written on the router.`,
    `${QUESTION} Paint and brushes are in the shed.`,
    `${QUESTION} Also, dinner at six.`,
    "What's the gate code? 10 minutes away.",
    "What's the dress code? Smart casual.",
    "What's the entry fee? 1200",
    "Which gate? 1204",
    "What password? Netflix",
    "Is the alarm set? Yep, 0630.",
    "Did you change the wifi password? Yes, yesterday.",
    "Do you know when the password expires? Friday.",
    "Forgot your password? Click below.",
    "What's your password policy? Strict",
  ])("leaves %j alone", (text) => {
    expect(mask(text)).toBe(text)
  })
})

describe("invariant: a short note that only names a password gives none away", () => {
  it.each([
    ["Wifi password orchardhouse", "Wifi password [hidden]"],
    ["Netflix pw orchard", "Netflix pw [hidden]"],
    [
      "Parking out back\nWifi password orchardhouse",
      "Parking out back\nWifi password [hidden]",
    ],
    ["password \u2192 bluebird", "password \u2192 [hidden]"],
    ["password -> bluebird", "password -> [hidden]"],
    ["wifi: velvetharbor", "wifi: [hidden]"],
    ["New wifi: orchardhouse", "New wifi: [hidden]"],
    ["Password (wifi) velvetorchard", "Password (wifi) [hidden]"],
    ["Garage keypad 4417", "Garage keypad [hidden]"],
    ["Front door: 4417", "Front door: [hidden]"],
    ["Buzzer 4417#", "Buzzer [hidden]"],
    // What each line starts with says what it holds, and nobody who said it.
    ["Wifi: velvetharbor\nGarage: 4417", "Wifi: [hidden]\nGarage: [hidden]"],
    [
      "Front door: 4417\nBack door: 9921",
      "Front door: [hidden]\nBack door: [hidden]",
    ],
    [
      "Buzzer: 4417\nCleaner: comes on friday",
      "Buzzer: [hidden]\nCleaner: comes on friday",
    ],
    ["Gate: 4417\nGate: 9921", "Gate: [hidden]\nGate: [hidden]"],
    ["alarm: 4829#", "alarm: [hidden]"],
    ["Google app password abcd efgh ijkl mnop", "Google app password [hidden]"],
    ["Backup codes abcd-efgh-ijkl", "Backup codes [hidden]"],
    ["login: dana / pw orchard", "login: dana / pw [hidden]"],
  ])("%j", (text, shown) => {
    expect(mask(text)).toBe(shown)
  })

  it.each([
    "Change wifi password",
    "Update password manager",
    "Netflix password sharing",
    "New password expiry",
    "Wifi password for the cabin",
    "Wifi: downstairs only",
    "wifi: included",
    "Garage: clean out",
    "Garage 2027",
    "Gate 12",
    "Alarm 0630",
    "Print backup codes for full-time staff",
    "Set up an app password that will work with this",
    `${"The plot is by the gate. ".repeat(21)}\nThe new password orchardhouse`,
  ])("leaves %j alone", (text) => {
    expect(mask(text)).toBe(text)
  })
})

describe("invariant: a part of an item that another part names is hidden", () => {
  it.each([
    ["4417", "gate code"],
    ["4417#", "This is the gate code."],
    ["velvetharbor", "wifi password"],
    ["Velvetharbor", "The wifi password for the cabin"],
    ["lantern copper meadow", "Password"],
  ])("%j over %j", (title, text) => {
    expect(item(title, text)).toEqual(["[hidden]", text])
    expect(item(text, title)).toEqual([text, "[hidden]"])
  })

  it.each([
    ["Netflix", "password"],
    ["Netflix", "change password"],
    ["Dana", "wifi password"],
    ["Call the bank", "password"],
    ["bluebird", "code"],
    ["buy milk", "gate"],
  ])("leaves %j over %j alone", (title, text) => {
    expect(item(title, text)).toEqual([title, text])
  })
})

describe("invariant: a password is hidden in other languages too", () => {
  it.each([
    ["Das Passwort f\u00FCr das WLAN ist velvetorchard.", "."],
    ["WLAN-Passwort: velvetorchard", ""],
    ["Das Passwort lautet velvetorchard", ""],
    ["Kennwort: velvetorchard", ""],
    ["La contrase\u00F1a del wifi es velvetorchard", ""],
    ["Le mot de passe est velvetorchard", ""],
    ["mot de passe : velvetorchard", ""],
    ["A senha \u00E9 velvetorchard, ok?", ", ok?"],
    ["La password \u00E8 velvetorchard", ""],
    ["Het wachtwoord is velvetorchard", ""],
    ["\u041F\u0430\u0440\u043E\u043B\u044C: velvetorchard", ""],
    ["\u041F\u0430\u0440\u043E\u043B\u044C \u2014 velvetorchard", ""],
    ["\u5BC6\u7801\u662Fvelvetorchard", ""],
    ["\u30D1\u30B9\u30EF\u30FC\u30C9\u306F velvetorchard", ""],
    // Two Cyrillic letters that look like Latin ones.
    ["The p\u0430ssw\u043Erd is velvetorchard", ""],
  ])("%j", (text, after) => {
    const start = text.slice(0, text.indexOf("velvetorchard"))
    expect(mask(text)).toBe(`${start}[hidden]${after}`)
    expect(holdsPassword(text)).toBe(true)
  })

  it("after a full-width colon", () => {
    expect(mask("\u5BC6\u7801\uFF1Avelvetorchard")).toBe(
      "\u5BC6\u7801:[hidden]"
    )
  })

  it.each([
    "The password is encrypted.",
    "Das Passwort ist falsch",
    "Das Passwort ist wichtig f\u00FCr alle",
    "Passwort vergessen",
    "Le mot de passe est incorrect",
    "La contrase\u00F1a es incorrecta",
    "A senha \u00E9 obrigat\u00F3ria",
    "A resenha \u00E9 boa",
    "Het wachtwoord is verlopen",
    "\u041F\u0430\u0440\u043E\u043B\u044C \u043D\u0435\u0432\u0435\u0440\u043D\u044B\u0439",
    "\u5BC6\u7801\u662F\u5FC5\u586B\u9879",
    "\u30D1\u30B9\u30EF\u30FC\u30C9\u306F\u5FC5\u8981\u3067\u3059",
  ])("leaves %j alone", (text) => {
    expect(mask(text)).toBe(text)
    expect(holdsPassword(text)).toBe(false)
  })
})

describe("the password manager advice", () => {
  it.each([
    ["Wifi password orchardhouse", true],
    [`${QUESTION}\nAda: velvetorchard`, true],
    // A code is no password that a manager would keep.
    ["What's the gate code?\nAda: 4829", false],
    [`${QUESTION}\nAda: on the fridge`, false],
  ])("%j: %s", (text, found) => {
    expect(holdsPassword(text)).toBe(found)
  })
})

describe("links without https", () => {
  it.each([
    "x.example/reset/8fk3kd92lsPq0zmm1",
    "greenhouse.example/login/8fk3kd9",
    "https://greenhouse.example/verify?token=8fk3kd9",
  ])("invariant: hides one that signs someone in: %s", (link) => {
    expect(mask(`Open ${link} now`)).toBe("Open [hidden] now")
  })

  it.each(["meet.google.com/abc-defg-hij", "forms.gle/Ab3dEf"])(
    "hides %s as a link where contact details are hidden",
    (link) => {
      expect(mask(`Join ${link} now`)).toBe(`Join ${link} now`)
      expect(mask(`Join ${link} now`, { hide: ["contact"] })).toBe(
        "Join [hidden] now"
      )
    }
  )

  it.each([
    "Read the Node.js/React notes",
    "The anchor com.depot/plane",
    "Bring towels and/or chairs, room 4.2/3",
  ])("leaves %j alone", (text) => {
    expect(mask(text, { hide: ["contact"] })).toBe(text)
  })
})

describe("names without their capitals, accents or spaces", () => {
  it.each([
    ["see DanaWhitlock.pdf", "see [hidden].pdf"],
    ["ask danawhitlock", "ask [hidden]"],
    ["ask @danaw or @dwhitlock", "ask [hidden] or [hidden]"],
    ["danas keys and dana's bag", "[hidden] keys and [hidden] bag"],
    ["call dana", "call [hidden]"],
    ["jose niguez came", "[hidden] came"],
    ["JoseNiguez.pdf", "[hidden].pdf"],
    ["\u00C1da called", "[hidden] called"],
  ])("hides a name eido knows: %s", (text, shown) => {
    expect(
      mask(text, {
        hide: ["people"],
        names: ["Dana Whitlock", "Jos\u00E9 \u00D1\u00EDguez", "Ada"],
      })
    ).toBe(shown)
  })

  it.each([
    ["Dana dentist", "[hidden] dentist"],
    ["lunch with rebecca", "lunch with [hidden]"],
    ["Peter's bike", "[hidden] bike"],
  ])("hides a first name in a short title: %s", (text, shown) => {
    expect(mask(text, { hide: ["people"] })).toBe(shown)
  })

  it.each([
    "Paint shed",
    "Will call back",
    "Mark forms done",
    "Grant proposal",
    "May trip",
    "Jan 4",
  ])("leaves the title %j alone", (text) => {
    expect(mask(text, { hide: ["people"] })).toBe(text)
  })
})

describe("amounts that only a word for paying gives away", () => {
  it.each([
    ["Venmo 1850", "Venmo [hidden]"],
    ["Send Dana 1,850", "Send Dana [hidden]"],
    ["send dana 1850 by Friday", "send dana [hidden] by Friday"],
    ["Check for 1850", "Check for [hidden]"],
    ["1850.00", "[hidden]"],
  ])("%s", (text, shown) => {
    expect(mask(text, { hide: ["amounts"] })).toBe(shown)
  })

  it.each([
    "Send 300 invitations",
    "Send it at 1500",
    "Check room 204",
    "Pay by 2027",
    "Send STOP to 48291",
    "Version 3.10 is out",
    "Ran 100.25 miles",
    "Notes of 2026.11",
  ])("leaves %j alone", (text) => {
    expect(mask(text, { hide: ["amounts"] })).toBe(text)
  })

  it("are no reason to leave a long number shown", () => {
    expect(mask("Send Dana 4821337 today", { hide: ["numbers"] })).toBe(
      "Send Dana [hidden] today"
    )
  })
})

describe("digits of other scripts", () => {
  it("count as digits", () => {
    const digits = "\u0664\u0668\u0662\u0669"
    expect(mask(`The code is ${digits}`)).toBe("The code is [hidden]")
    expect(mask(`order ${digits}${digits}`, { hide: ["numbers"] })).toBe(
      "[hidden]"
    )
  })
})
