import { defineFeature } from "../model"

const choose = {
  kind: "open",
  label: "Choose a model",
  thing: "model",
} as const

const install = {
  kind: "terminal",
  label: "Set it up on this Mac",
  command: "pnpm --filter @eido/infra llama install",
} as const

export const model = defineFeature({
  id: "model",
  title: "AI on this Mac",
  group: "ai",
  needed: true,
  tip: "The model runs on the Mac itself, so what it reads stays here. Without a model eido still collects, but answers nothing.",
  steps: [
    {
      id: "download",
      version: 1,
      title: "Download a model",
      tip: "It takes 12 to 22 GB on the disk. eido checks that what arrives is exactly what its maker published.",
      action: choose,
      done: { check: "model.file", codes: ["ready"] },
    },
    {
      id: "keep-running",
      version: 1,
      title: "Keep the model running",
      only: { platform: "darwin" },
      action: install,
      done: {
        check: "model.server",
        codes: ["answering", "loading", "stopped"],
      },
    },
  ],
  checks: [
    {
      id: "model.file",
      codes: {
        ready: { level: "ok", says: "The model is on this Mac." },
        missing: {
          level: "warn",
          says: "There is no AI model on this Mac.",
          means:
            "eido cannot answer questions, write your brief or sort your mail.",
          fix: choose,
        },
        damaged: {
          level: "warn",
          says: "The model on this Mac is not complete.",
          means: "eido does not use it. Download it again.",
          fix: choose,
        },
        unknown: {
          level: "warn",
          says: "eido does not know the model it was told to use.",
          means: "It answers nothing until you choose one.",
          fix: choose,
        },
        "no-engine": {
          level: "warn",
          says: "The program that runs the model is missing or has the wrong version.",
          means: "eido cannot answer questions.",
          fix: {
            kind: "terminal",
            label: "Install it again",
            command: "pnpm --filter @eido/infra llama fetch --build-only",
          },
        },
      },
    },
    {
      id: "model.server",
      after: ["model.file"],
      codes: {
        answering: { level: "ok", says: "The model is ready to answer." },
        loading: {
          level: "note",
          says: "The model is starting.",
          means: "It takes a minute or two after the Mac starts.",
        },
        stopped: {
          level: "warn",
          says: "The model is not running.",
          means:
            "eido still collects, but answers nothing and writes no brief.",
          fix: {
            kind: "repair",
            label: "Start the model",
            repair: "start-model",
          },
        },
        "not-set-up": {
          level: "warn",
          says: "The model does not start by itself on this Mac.",
          means: "eido cannot answer questions.",
          fix: install,
        },
      },
    },
    {
      // What core says of the model it asks; the two checks above look at it from outside.
      id: "model.use",
      after: ["model.file", "model.server"],
      codes: {
        ok: { level: "ok", says: "eido can use the model." },
        "not-set": {
          level: "warn",
          says: "eido was never told to use a model.",
          means: "It cannot answer questions.",
          fix: choose,
        },
        failing: {
          level: "warn",
          says: "The model runs, but eido cannot work with it.",
          means: "eido answers nothing and writes no brief.",
          fix: choose,
        },
      },
    },
  ],
})
