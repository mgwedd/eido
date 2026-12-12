import type { StackModelList } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { modelProfilesView } from "./settings-models"

type Profile = StackModelList["profiles"][number]

const BASE: Profile = {
  id: "default",
  model: "Example-Model-8B",
  quantization: "Q4_K_M",
  sizeBytes: 4_900_000_000,
  disk: "present",
  verified: true,
  origin: "lock",
  isDefault: true,
}

function view(profile: Partial<Profile>) {
  return modelProfilesView({
    active: "default",
    profiles: [{ ...BASE, ...profile }],
  }).profiles[0]
}

describe("modelProfilesView", () => {
  it("copies the active id and a shipped profile in full", () => {
    expect(modelProfilesView({ active: "default", profiles: [BASE] })).toEqual({
      active: "default",
      profiles: [BASE],
    })
  })

  it("never names the model of a profile the owner added", () => {
    expect(
      view({ origin: "user", model: "Owner-Private-Finetune-7B" })
    ).toEqual({
      id: "default",
      quantization: "Q4_K_M",
      sizeBytes: 4_900_000_000,
      disk: "present",
      verified: true,
      origin: "user",
      isDefault: true,
    })
  })

  it.each([
    ["a path", "/Users/example/models/secret.gguf"],
    ["a URL with a query", "https://example.invalid/m.gguf?token=PLANTED"],
    ["a space", "model name PLANTED"],
    ["a leading dot", ".hidden-model"],
    ["201 characters", `a${"b".repeat(200)}`],
  ])("leaves out a shipped model name that is %s", (_name, model) => {
    expect(view({ model })?.model).toBeUndefined()
  })

  it.each([
    ["a path", "/tmp/PLANTED"],
    ["a space", "Q4 K"],
    ["33 characters", `Q${"4".repeat(32)}`],
    ["empty", ""],
  ])("leaves out a quantization that is %s", (_name, quantization) => {
    expect(view({ quantization })?.quantization).toBeUndefined()
  })

  it("carries each disk state and the verified flag as the supervisor reports them", () => {
    expect(view({ disk: "wrong_size", verified: false })).toMatchObject({
      disk: "wrong_size",
      verified: false,
    })
    expect(view({ disk: "missing" })).toMatchObject({ disk: "missing" })
  })

  it("lists no profiles when the supervisor has none", () => {
    expect(modelProfilesView({ active: "default", profiles: [] })).toEqual({
      active: "default",
      profiles: [],
    })
  })
})
