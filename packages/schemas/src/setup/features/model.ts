import { defineFeature } from "../model"
import { guide, makeRoom } from "./shared"

const choose = {
  kind: "open",
  label: "Choose a model",
  thing: "model",
} as const

const turnSmallOff = {
  kind: "terminal",
  label: "Turn the smaller one off",
  command: "pnpm --filter @eido/infra llama use --small --off",
} as const

const secondModel = guide(
  "How to set it up again",
  "infra/llama-server.md#a-second-smaller-model"
)

const install = {
  kind: "terminal",
  label: "Set it up on the Mac",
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
      tip: "The suggested one takes about 5 GB on the disk, larger ones 12 to 22 GB. eido checks that what arrives is exactly what its maker published.",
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
    {
      // Told once to someone who runs the model eido suggested before. It switches nothing by
      // itself; keeping it is an answer too, so the person can tick it.
      id: "smaller",
      version: 1,
      title: "Choose the smaller model or keep yours",
      tip: "eido now suggests a model of 5 GB instead of 14 GB, which leaves more memory for the rest. Nobody has measured yet how its answers compare. Yours keeps running unless you switch.",
      action: choose,
      done: { check: "model.choice", codes: ["suggested", "yours"] },
      ticks: true,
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
        "no-room": {
          level: "warn",
          says: "There is no AI model on this Mac, and too little room for one: it needs {detail}.",
          means:
            "eido cannot answer questions, write your brief or sort your mail.",
          fix: makeRoom,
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
      id: "model.choice",
      codes: {
        suggested: { level: "ok", says: "eido uses the model it suggests." },
        yours: { level: "ok", says: "eido uses the model you chose." },
        before: {
          level: "ok",
          says: "eido uses the larger model it suggested before.",
        },
      },
    },
    {
      // The second model is only ever a quicker way: without it the main one does the same jobs.
      id: "model.small",
      after: ["model.file"],
      codes: {
        off: { level: "off", says: "There is no second, smaller model." },
        answering: {
          level: "ok",
          says: "The second, smaller model is ready to answer.",
        },
        loading: {
          level: "note",
          says: "The second, smaller model is starting.",
          means: "Until then the main model does its jobs.",
        },
        stopped: {
          level: "warn",
          says: "The second, smaller model is not running.",
          means: "The main model does its jobs, so short answers take longer.",
          fix: {
            kind: "repair",
            label: "Start it again",
            repair: "start-model",
          },
        },
        "not-usable": {
          level: "warn",
          says: "The second, smaller model is not on this Mac as it should be.",
          means: "The main model does its jobs, so short answers take longer.",
          fix: secondModel,
        },
        "not-set-up": {
          level: "warn",
          says: "The second, smaller model does not start by itself on this Mac.",
          means: "The main model does its jobs, so short answers take longer.",
          fix: secondModel,
        },
        "no-memory": {
          level: "warn",
          says: "This Mac has too little memory for both of its AI models.",
          means:
            "The smaller one does not start, and the main one does its jobs.",
          fix: turnSmallOff,
        },
        same: {
          level: "warn",
          says: "The main model and the second, smaller one are the same model.",
          means: "The second one does not start, and is of no use.",
          fix: turnSmallOff,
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
