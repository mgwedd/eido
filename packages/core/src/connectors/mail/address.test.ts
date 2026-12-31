import { describe, expect, test } from "vitest"
import { asciiAddress } from "./address"

describe("asciiAddress", () => {
  test.each([
    ["Rowan@Hill.example", "Rowan@hill.example"],
    ["rowan@hill.example.", "rowan@hill.example"],
    ["rowan@b\u00fccher.example", "rowan@xn--bcher-kva.example"],
    ["rowan+rent@mail.hill.example", "rowan+rent@mail.hill.example"],
  ])("%s is %s", (address, ascii) => expect(asciiAddress(address)).toBe(ascii))

  test.each([
    // A Cyrillic letter that looks like one of the address.
    ["r\u043ewan@hill.example"],
    ["\u212aim@hill.example"],
    ["rowan@localhost"],
    ["rowan@127.0.0.1"],
    ["rowan@[127.0.0.1]"],
    ["rowan@hill.example/x"],
    ["@hill.example"],
    [""],
  ])("%s is none", (address) => expect(asciiAddress(address)).toBeUndefined())
})
