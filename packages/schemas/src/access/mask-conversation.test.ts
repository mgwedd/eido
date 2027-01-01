import { describe, expect, it } from "vitest"
import { maskParts, maskText, maskedText } from "./mask"

const mask = (text: string, names?: string[]) =>
  maskedText(
    maskText(text, {
      hide: [],
      terms: {},
      ...(names === undefined ? {} : { names }),
    })
  )

describe("invariant: a password told in two texts is hidden", () => {
  it.each([
    [
      "Owner: What's the wifi password?\nMom: sunflower",
      "Owner: What's the wifi password?\nMom: [hidden]",
    ],
    [
      "Mom: the password is\nMom: sunflower",
      "Mom: the password is\nMom: [hidden]",
    ],
    [
      "Owner: whats the wifi password\nMira: oh it's sunflower, all lowercase",
      "Owner: whats the wifi password\nMira: oh it's [hidden], all lowercase",
    ],
    [
      "Owner: Do you have the wifi password?\nMira: sure one sec\nMira: blue horse battery\nOwner: thanks",
      "Owner: Do you have the wifi password?\nMira: sure one sec\nMira: [hidden]\nOwner: thanks",
    ],
    [
      "Owner: wifi pass?\nMira: I think Sunflower!Lane or so",
      "Owner: wifi pass?\nMira: I think [hidden] or so",
    ],
    [
      "Owner: wifi pass?\nMira: it's sunflower lane no caps\nMira: Tobin set it up",
      "Owner: wifi pass?\nMira: it's [hidden] no caps\nMira: Tobin set it up",
    ],
    [
      "Owner: wifi pass?\nMira: sunflower I think",
      "Owner: wifi pass?\nMira: [hidden] I think",
    ],
    [
      "Owner: Wie ist das WLAN-Passwort?\nMira: sonnenblume",
      "Owner: Wie ist das WLAN-Passwort?\nMira: [hidden]",
    ],
    [
      "+15555550123: Wifi password\n+15555550123: sunflower\nOwner: is sunflower right?",
      "+15555550123: Wifi password\n+15555550123: [hidden]\nOwner: is [hidden] right?",
    ],
    [
      "Mira: here's the wifi password\nMira: sunflower\nOwner: thanks",
      "Mira: here's the wifi password\nMira: [hidden]\nOwner: thanks",
    ],
    [
      "Owner: wifi password pls\nMira: sunflower",
      "Owner: wifi password pls\nMira: [hidden]",
    ],
    [
      "Mira: sunflower22\nMira: that's the wifi password",
      "Mira: [hidden]\nMira: that's the wifi password",
    ],
    [
      "Mira: sunflower\nMira: ^ password for the cabin",
      "Mira: [hidden]\nMira: ^ password for the cabin",
    ],
    [
      "Owner: wifi password?\nMira: sun\nMira: flower\nMira: lol\nOwner: dinner",
      "Owner: wifi password?\nMira: [hidden]\nMira: [hidden]\nMira: lol\nOwner: dinner",
    ],
    [
      "Owner: Wie lautet das WLAN Passwort\nMira: sonnenblume",
      "Owner: Wie lautet das WLAN Passwort\nMira: [hidden]",
    ],
    [
      "Owner: 비밀번호 뭐야\nMira: haebaragi",
      "Owner: 비밀번호 뭐야\nMira: [hidden]",
    ],
    [
      "Owner: パスワード教えて\nMira: himawari",
      "Owner: パスワード教えて\nMira: [hidden]",
    ],
    [
      "Owner: ما هي كلمة المرور\nMira: sunflower",
      "Owner: ما هي كلمة المرور\nMira: [hidden]",
    ],
  ])("%j", (text, shown) => {
    expect(mask(text)).toBe(shown)
    // The same with nothing but the names to tell that it is a conversation.
    expect(
      mask(text.replaceAll("Owner:", "Tobin:"), ["Mom", "Mira", "Tobin"])
    ).toBe(shown.replaceAll("Owner:", "Tobin:"))
  })

  it.each([
    ["yes", "yes"],
    ["ok", "ok"],
    ["no idea", "no idea"],
    ["sure one sec", "sure one sec"],
    ["ask Tobin about it", "ask Tobin about it"],
    ["I'll send it at 7:30pm", "I'll send it at 7:30pm"],
    ["the same as before", "the same as before"],
    ["Tobin knows", "Tobin knows"],
    ["look on the fridge", "look on the fridge"],
  ])("and an ordinary answer is not: %s", (answer, shown) => {
    const asked = "Owner: What's the wifi password?\nMom: "
    expect(mask(asked + answer)).toBe(asked + shown)
  })

  it("nor is what comes long after", () => {
    const text =
      "Owner: What's the wifi password?\nMom: hi\nMom: ok\nMom: wait\nMom: yes\nMom: soon\nMom: dinner"
    expect(mask(text)).toBe(text)
  })

  it("nor a name in front of a line, though a stranger's could be the password", () => {
    expect(
      mask(
        "Kit Marsh 🐻: the password is\nKit Marsh 🐻: sunflower\nKit Marsh 🐻: ok"
      )
    ).toBe(
      "Kit Marsh 🐻: the password is\nKit Marsh 🐻: [hidden]\nKit Marsh 🐻: ok"
    )
    expect(mask("the password is\nlantern: moss")).not.toContain("lantern")
  })

  it.each([
    ["Owner: gate?\nMira: the code is\n4829: front door", "4829"],
    [
      "Owner: gate?\nMira: the password is\nSunflower: for the wifi",
      "Sunflower",
    ],
    [
      "Owner: gate?\nMira: the password is\nsunflower: for the wifi",
      "sunflower",
    ],
  ])("takes no value for a name: %j", (text, secret) => {
    expect(mask(text)).not.toContain(secret)
    expect(mask(text, ["Mira"])).not.toContain(secret)
  })

  it("hides both when it cannot tell a name from the value", () => {
    expect(mask("Mira: the password is\nTobin: sunflower")).toBe(
      "Mira: the password is\n[hidden]: [hidden]"
    )
    expect(mask("Mira: the password is\nTobin: sunflower", ["Tobin"])).toBe(
      "Mira: the password is\nTobin: [hidden]"
    )
  })

  it("knows someone who says one thing among longer texts", () => {
    expect(
      mask("Owner: Hi all\nhow are you\nOwner: wifi password?\nMom: sunflower")
    ).toBe("Owner: Hi all\nhow are you\nOwner: wifi password?\nMom: [hidden]")
  })

  it("while what stands in front of a line in any other text is read with it", () => {
    expect(mask("Network: Harbor\nPassword: sunflower\nHost: yard")).toBe(
      "Network: Harbor\nPassword: [hidden]\nHost: yard"
    )
    expect(mask("Owner: Password: sunflower")).toBe("Owner: Password: [hidden]")
  })

  it("and in any other text a lone word on the next line answers, and a name does not", () => {
    expect(mask("Can you send the password?\nsunflower")).toBe(
      "Can you send the password?\n[hidden]"
    )
    const signed = "Can you send the password?\nDana"
    expect(mask(signed)).toBe(signed)
  })

  it("hides one of several lines, and not the names between them", () => {
    expect(mask(`Owner: -----BEGIN ${"PRIVATE"} KEY-----\nMira: abc`)).toBe(
      "Owner: [hidden]Mira: [hidden]"
    )
  })
})

describe("maskParts", () => {
  it("gives each part as it reads in the whole text, wherever folding moved it", () => {
    const said = ["Wi\u200Bfi password?", "sunflower", "ok \uFF17", ""]
    let raw = ""
    const parts = said.map((text) => {
      const start = raw.length
      raw += `${text}\n`
      return { start, end: start + text.length }
    })
    expect(
      maskParts(raw, parts, { hide: [], terms: {} }).map(maskedText)
    ).toEqual(["Wifi password?", "[hidden]", "ok 7", ""])
  })
})

describe("invariant: a code told in two texts is hidden", () => {
  it.each([
    [
      "Owner: gate code?\nMira: one sec\nMira: 4829",
      "Owner: gate code?\nMira: one sec\nMira: [hidden]",
    ],
    [
      "Mira: 4829\nMira: that's the gate code\nOwner: dinner?",
      "Mira: [hidden]\nMira: that's the gate code\nOwner: dinner?",
    ],
    ["Mira: 4829\nMira: gate code", "Mira: [hidden]\nMira: gate code"],
    [
      "Owner: Türcode?\nMira: gleich\nMira: 4829",
      "Owner: Türcode?\nMira: gleich\nMira: [hidden]",
    ],
  ])("%j", (text, shown) => {
    expect(mask(text)).toBe(shown)
  })

  it.each([
    "Mira: Lunch\nMira: that's the plan\nMira: 1800 Main",
    "Owner: gate code?\nMira: no idea\nMira: ask Tobin\nMira: dinner at 7:30pm",
    "Owner: I forgot the gate code\nMira: again?\nMira: Tobin has it",
  ])("and nothing else is: %j", (text) => {
    expect(mask(text)).toBe(text)
  })

  it("in the time of one reading, however many lines name one", () => {
    const lines = ["a: gate code?", "a: that's the code", "b: sun", "b: 4829"]
    const text = `${lines.join("\n")}\n`.repeat(2_500)
    const began = performance.now()
    mask(text, ["a", "b"])
    expect(performance.now() - began).toBeLessThan(5_000)
  })
})
