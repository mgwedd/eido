// The second, smaller model: its slot in the settings file, its LaunchAgent and its launcher.
import { describe, expect, it } from "vitest"

import { main } from "./cli.ts"
import {
  BIN,
  E4B,
  E4B_SHA,
  E4B_SIZE,
  fail,
  harness,
  HOME,
  MODEL,
  OK,
  PLIST,
  PRINT,
  QWEN,
  QWEN_PASS,
  RECORD,
  reply,
  ROOT,
  SETTINGS,
  SMALL_PLIST,
  SMALL_PRINT,
  tick,
  WIN,
  type Options,
} from "./test-support.ts"

const TARGET = "gui/501/com.eido.llama-server-small"
const BOOTSTRAP = `launchctl bootstrap gui/501 ${SMALL_PLIST}`
const BOOTOUT = `launchctl bootout ${TARGET}`
const KICKSTART = `launchctl kickstart -k ${TARGET}`
const HEADER =
  "# Written by the Eido stack (pnpm stack:setup). Non-secret settings only.\n"
const SMALL_SET = `${HEADER}EIDO_LLAMA_SMALL_MODEL=gemma-4-e4b\n`
const MAIN_26B = "EIDO_LLAMA_MODEL=gemma-4-26b-a4b\n"
const BOTH_SET = `${SMALL_SET}${MAIN_26B}`
const REFUSED = { code: 5, stdout: "", stderr: "Input/output error\n" }
const DOWN = { "/health": new Error("ECONNREFUSED") }
const RESTART_CORE =
  "restart core (Restart both on the health card, or pnpm stack:stop, then pnpm stack:prod --background)"

/** A Mac with E4B downloaded and launchd accepting the small agent. */
const mac = (o: Options = {}) =>
  harness({
    ...o,
    files: { [E4B]: "", ...o.files },
    runs: { [BOOTSTRAP]: OK, ...o.runs },
  })

describe("llama use ID --small", () => {
  it("sets the small model and loads its LaunchAgent, and writes down the main one it runs beside", async () => {
    const h = mac({ files: { [SETTINGS]: "EIDO_CORE_PORT=4000\n" } })
    expect(await main(["use", "gemma-4-e4b", "--small"], h.deps)).toBe(0)
    expect(h.written[SETTINGS]).toBe(
      `${HEADER}EIDO_CORE_PORT=4000\nEIDO_LLAMA_SMALL_MODEL=gemma-4-e4b\n${MAIN_26B}`
    )
    expect(Object.keys(h.written).sort()).toEqual(
      [SETTINGS, SMALL_PLIST].sort()
    )
    expect(h.ran).toEqual([SMALL_PRINT, BOOTSTRAP])
    expect(h.out).toEqual([
      `ok: EIDO_LLAMA_MODEL=gemma-4-26b-a4b in ${SETTINGS}`,
      `ok: EIDO_LLAMA_SMALL_MODEL=gemma-4-e4b in ${SETTINGS}`,
      `ok: started ${TARGET}; it verifies and loads gemma-4-e4b beside gemma-4-26b-a4b`,
      `logs: ${HOME}/Library/Logs/eido/llama-server-small.out.log and ${HOME}/Library/Logs/eido/llama-server-small.err.log`,
      `next: ${RESTART_CORE}, so eido finds the small model and gives it the short jobs`,
    ])
  })

  it("takes the flag before the id too", async () => {
    const h = mac()
    expect(await main(["use", "--small", "gemma-4-e4b"], h.deps)).toBe(0)
    expect(h.files[SETTINGS]).toBe(BOTH_SET)
  })

  it("puts neither the profile nor the port in the plist, since the launcher reads both at each start", async () => {
    const h = mac()
    await main(["use", "gemma-4-e4b", "--small"], h.deps)
    const plist = h.written[SMALL_PLIST]
    expect(plist).toContain(
      `<key>EIDO_STACK_DIR</key>\n    <string>${ROOT}</string>`
    )
    expect(plist).toContain(
      `<key>EIDO_LLAMA_SERVER_BIN</key>\n    <string>${BIN}</string>`
    )
    expect(plist).not.toMatch(/PORT|_MODEL</)
  })

  it("restarts the agent when it is already loaded from the same plist", async () => {
    const h = mac()
    await main(["use", "gemma-4-e4b", "--small"], h.deps)
    const again = mac({
      files: { ...h.files },
      runs: { [SMALL_PRINT]: OK, [KICKSTART]: OK },
    })
    expect(await main(["use", "gemma-4-e4b", "--small"], again.deps)).toBe(0)
    expect(again.ran).toEqual([SMALL_PRINT, KICKSTART])
    expect(again.out.at(-1)).toBe(
      `eido needs no restart if it already runs with a small model; otherwise ${RESTART_CORE}`
    )
  })

  it("replaces an agent loaded from another plist once launchd has let go of it", async () => {
    const h = mac({ files: { [SMALL_PLIST]: "old" } })
    // Loaded, still loaded right after bootout, then gone.
    const loaded = [true, true, false]
    const { run } = h.deps
    h.deps.run = async (command, args) => {
      const result = await run(command, args)
      if ([command, ...args].join(" ") !== SMALL_PRINT) return result
      return { ...OK, code: loaded.shift() === true ? 0 : 1 }
    }
    expect(await main(["use", "gemma-4-e4b", "--small"], h.deps)).toBe(0)
    expect(h.ran).toEqual([
      SMALL_PRINT,
      BOOTOUT,
      SMALL_PRINT,
      SMALL_PRINT,
      BOOTSTRAP,
    ])
    expect(h.files[SMALL_PLIST]).toContain("<string>--small</string>")
  })

  it("leaves neither the setting nor the plist when launchd refuses a first small model", async () => {
    const h = mac({ runs: { [BOOTSTRAP]: REFUSED } })
    expect(await main(["use", "gemma-4-e4b", "--small"], h.deps)).toBe(1)
    expect(h.err).toEqual(["FAIL: launchctl bootstrap: Input/output error"])
    // The setting stands for a server that is there, and the plist would start at every login.
    expect(h.files[SETTINGS]).toBe(`${HEADER}${MAIN_26B}`)
    expect(h.files).not.toHaveProperty([SMALL_PLIST])
  })

  it("clears the setting when the plist cannot be written", async () => {
    const h = mac()
    h.deps.fs.writeFile = () => {
      throw new Error("EACCES: permission denied")
    }
    expect(await main(["use", "gemma-4-e4b", "--small"], h.deps)).toBe(1)
    expect(h.err).toEqual(["FAIL: EACCES: permission denied"])
    expect(h.files[SETTINGS]).toBe(`${HEADER}${MAIN_26B}`)
  })

  it("removes an agent left without a setting when it cannot be restarted", async () => {
    const set = mac()
    await main(["use", "gemma-4-e4b", "--small"], set.deps)
    for (const bootout of [OK, REFUSED]) {
      const h = mac({
        files: { ...set.files, [SETTINGS]: MAIN_26B },
        runs: {
          [SMALL_PRINT]: OK,
          [KICKSTART]: REFUSED,
          [BOOTOUT]: bootout,
        },
      })
      expect(await main(["use", "gemma-4-e4b", "--small"], h.deps)).toBe(1)
      expect(h.files[SETTINGS]).toBe(`${HEADER}${MAIN_26B}`)
      expect(h.files).not.toHaveProperty([SMALL_PLIST])
      expect(h.ran.at(-1)).toBe(BOOTOUT)
      expect(h.err).toEqual([
        "FAIL: launchctl kickstart: Input/output error",
        ...(bootout === OK
          ? []
          : [
              "FAIL: launchctl bootout: Input/output error; run llama use --small --off",
            ]),
      ])
    }
  })

  describe("when another small model was set and the new one cannot be started", () => {
    const OSS_SET = `${HEADER}EIDO_LLAMA_SMALL_MODEL=gpt-oss-20b\n${MAIN_26B}`

    it("puts its setting and its plist back, and loads it again", async () => {
      const h = mac({ files: { [SMALL_PLIST]: "old", [SETTINGS]: OSS_SET } })
      // launchd refuses the new plist and takes the old one.
      const { run } = h.deps
      const loaded: (string | undefined)[] = []
      h.deps.run = async (command, args) => {
        const result = await run(command, args)
        if (args[0] !== "bootstrap") return result
        loaded.push(h.files[SMALL_PLIST])
        return h.files[SMALL_PLIST] === "old" ? OK : REFUSED
      }
      expect(await main(["use", "gemma-4-e4b", "--small"], h.deps)).toBe(1)
      expect(h.files[SETTINGS]).toBe(OSS_SET)
      expect(h.files[SMALL_PLIST]).toBe("old")
      expect(loaded).toEqual([
        expect.stringContaining("<string>--small</string>"),
        "old",
      ])
      expect(h.err).toEqual(["FAIL: launchctl bootstrap: Input/output error"])
      expect(h.out.at(-1)).toBe("note: gpt-oss-20b stays the small model")
    })

    it("says so when launchd refuses that one too", async () => {
      const h = mac({
        files: { [SMALL_PLIST]: "old", [SETTINGS]: OSS_SET },
        runs: { [BOOTSTRAP]: REFUSED },
      })
      expect(await main(["use", "gemma-4-e4b", "--small"], h.deps)).toBe(1)
      expect(h.files[SETTINGS]).toBe(OSS_SET)
      expect(h.files[SMALL_PLIST]).toBe("old")
      expect(h.err.at(-1)).toBe(
        "FAIL: gpt-oss-20b stays the small model, but its server does not run; run llama use gpt-oss-20b --small"
      )
    })

    it("never writes a small model that only this shell names", async () => {
      const h = mac({
        env: { EIDO_LLAMA_SMALL_MODEL: "gpt-oss-20b" },
        runs: { [BOOTSTRAP]: REFUSED },
      })
      expect(await main(["use", "gemma-4-e4b", "--small"], h.deps)).toBe(1)
      expect(h.files[SETTINGS]).toBe(`${HEADER}${MAIN_26B}`)
      expect(h.files).not.toHaveProperty([SMALL_PLIST])
    })
  })

  it("refuses what launch would refuse, writing and starting nothing", async () => {
    const cases: [string, ReturnType<typeof harness>, RegExp][] = [
      [
        "gemma-4-e4b",
        harness(),
        /E4B_q4_0-it\.gguf is not on disk; run llama fetch --model gemma-4-e4b first$/,
      ],
      [
        "gpt-oss-20b",
        mac({ files: { [`${ROOT}/models/gpt-oss-20b-MXFP4.gguf`]: "" } }),
        /^FAIL: profile gpt-oss-20b has not passed llama check-template/,
      ],
      ["nope", mac(), /^FAIL: unknown model profile "nope"/],
      [
        "gemma-4-26b-a4b",
        mac(),
        /^FAIL: gemma-4-26b-a4b cannot be both the main and the small model/,
      ],
      [
        "gemma-4-e4b",
        mac({ totalMemory: 24 * 1024 ** 3 }),
        /^FAIL: gemma-4-26b-a4b \(14\.4 GB file\) and gemma-4-e4b \(5\.2 GB file\) do not fit .* the limit is 17\.2 GB, 67% of this machine's memory/,
      ],
      [
        "gemma-4-e4b",
        mac({ files: { [SETTINGS]: "EIDO_LLAMA_SMALL_PORT=8080\n" } }),
        /^FAIL: the small model needs a port of its own/,
      ],
      ...["EIDO_LLAMA_PORT=8082", "EIDO_CORE_PORT=8082"].map(
        (line): [string, ReturnType<typeof harness>, RegExp] => [
          "gemma-4-e4b",
          mac({ files: { [SETTINGS]: `${line}\n` } }),
          /^FAIL: the small model needs a port of its own: EIDO_LLAMA_SMALL_PORT must differ/,
        ]
      ),
      [
        "gemma-4-e4b",
        mac({ env: { EIDO_LLAMA_SERVER_BIN: "/missing/llama-server" } }),
        /^FAIL: no llama-server at \/missing\/llama-server/,
      ],
    ]
    for (const [id, h, message] of cases) {
      expect(await main(["use", id, "--small"], h.deps)).toBe(1)
      expect(h.err).toHaveLength(1)
      expect(h.err[0]).toMatch(message)
      expect(h.written).toEqual({})
      expect(h.ran).toEqual([])
    }
  })

  it("points at the plane plan in split mode, where core is a daemon behind pf", async () => {
    const h = mac({ files: { [SETTINGS]: "EIDO_STACK_PLANE=split\n" } })
    expect(await main(["use", "gemma-4-e4b", "--small"], h.deps)).toBe(0)
    expect(h.out.at(-1)).toMatch(
      /^next: run the plane plan again and apply it \(infra\/plane-split\.md, "Update"\)/
    )
  })

  it("says when an exported port is not the one the agent reads", async () => {
    const h = mac({ env: { EIDO_LLAMA_SMALL_PORT: "18082" } })
    expect(await main(["use", "gemma-4-e4b", "--small"], h.deps)).toBe(0)
    expect(h.out).toContain(
      `note: EIDO_LLAMA_SMALL_PORT is exported in this shell; the LaunchAgent and the stack read it from ${SETTINGS}`
    )
  })

  it("names the foreground command off macOS", async () => {
    const h = harness({
      platform: { os: "linux", arch: "x64" },
      env: { EIDO_STACK_DIR: "/stack", EIDO_LLAMA_SERVER_BIN: BIN },
      files: {
        "/models/gemma-4-26B_q4_0-it.gguf": "",
        "/models/gemma-4-E4B_q4_0-it.gguf": "",
      },
    })
    h.deps.env = { ...h.deps.env, EIDO_MODEL_DIR: "/models" }
    h.deps.probe.size = () => Promise.resolve(E4B_SIZE)
    expect(await main(["use", "gemma-4-e4b", "--small"], h.deps)).toBe(0)
    expect(h.files["/stack/stack.env"]).toBe(BOTH_SET)
    expect(h.ran).toEqual([])
    expect(h.out[2]).toBe(
      "no LaunchAgent on this platform (#629); run llama launch --small in a terminal of its own to serve gemma-4-e4b"
    )
  })

  it("refuses E4B on a fresh machine, where it is the main model already", async () => {
    const h = mac()
    delete h.files[MODEL]
    expect(await main(["use", "gemma-4-e4b", "--small"], h.deps)).toBe(1)
    expect(h.err[0]).toMatch(
      /^FAIL: gemma-4-e4b cannot be both the main and the small model/
    )
    expect(h.written).toEqual({})
  })

  it("refuses the model launchd's main server runs, whatever this shell names as the main one", async () => {
    const h = mac({ env: { EIDO_LLAMA_MODEL: "gpt-oss-20b" } })
    delete h.files[MODEL]
    expect(await main(["use", "gemma-4-e4b", "--small"], h.deps)).toBe(1)
    expect(h.err[0]).toContain("cannot be both the main and the small model")
    expect(h.written).toEqual({})
  })

  it("rejects flags and ids it cannot read, so a typo never changes the main model", async () => {
    for (const args of [
      ["gemma-4-e4b", "--smal"],
      ["gemma-4-e4b", "gemma-4-26b-a4b", "--small"],
      ["gemma-4-e4b", "--small", "--small"],
      ["gemma-4-e4b", "--small", "--off"],
      ["gemma-4-e4b", "--off"],
      ["--small"],
      ["--off"],
    ]) {
      const h = mac()
      expect(await main(["use", ...args], h.deps)).toBe(2)
      expect(h.written).toEqual({})
    }
  })
})

describe("llama use --small --off", () => {
  it("boots the agent out, removes its plist and clears only its setting", async () => {
    const h = mac({
      files: {
        [PLIST]: "main",
        [SMALL_PLIST]: "small",
        [SETTINGS]:
          "EIDO_LLAMA_MODEL=gemma-4-26b-a4b\nEIDO_LLAMA_SMALL_MODEL=gemma-4-e4b\n",
      },
      runs: { [PRINT]: OK, [SMALL_PRINT]: OK, [BOOTOUT]: OK },
    })
    expect(await main(["use", "--small", "--off"], h.deps)).toBe(0)
    expect(h.ran).toEqual([SMALL_PRINT, BOOTOUT])
    expect(h.removed).toEqual([SMALL_PLIST])
    expect(h.files[SETTINGS]).toBe(
      `${HEADER}EIDO_LLAMA_MODEL=gemma-4-26b-a4b\n`
    )
    expect(h.out).toEqual([
      `ok: ${TARGET} is not loaded and its plist is gone`,
      `ok: EIDO_LLAMA_SMALL_MODEL is not set in ${SETTINGS}`,
      `next: ${RESTART_CORE}. Until then eido still tries the small model first, then uses the main one`,
    ])
  })

  it("keeps the setting when launchd will not let the agent go", async () => {
    const h = mac({
      files: { [SMALL_PLIST]: "small", [SETTINGS]: SMALL_SET },
      runs: { [SMALL_PRINT]: OK },
    })
    expect(await main(["use", "--small", "--off"], h.deps)).toBe(1)
    expect(h.files[SETTINGS]).toBe(SMALL_SET)
    expect(h.removed).toEqual([])
  })

  it("asks for no core restart when there was no small model", async () => {
    const h = mac()
    expect(await main(["use", "--small", "--off"], h.deps)).toBe(0)
    expect(h.out.some((line) => line.startsWith("next:"))).toBe(false)
  })

  it("clears the setting on Windows, where there is no agent", async () => {
    const settings = "C:\\Local\\eido-dev\\stack.env"
    const h = harness({
      platform: WIN,
      env: { LOCALAPPDATA: "C:\\Local" },
      files: { [settings]: SMALL_SET },
    })
    expect(await main(["use", "--small", "--off"], h.deps)).toBe(0)
    expect(h.files[settings]).toBe(HEADER)
    expect(h.ran).toEqual([])
  })
})

describe("llama use ID with a small model set", () => {
  const files = {
    [QWEN]: "",
    [RECORD]: QWEN_PASS,
    [SETTINGS]: SMALL_SET,
  }

  it("refuses a main model that does not fit beside the small one", async () => {
    const h = mac({ files })
    expect(await main(["use", "qwen3.6-35b-a3b"], h.deps)).toBe(1)
    expect(h.err[0]).toMatch(
      /^FAIL: qwen3\.6-35b-a3b \(22\.1 GB file\) and gemma-4-e4b \(5\.2 GB file\) do not fit/
    )
    expect(h.written).toEqual({})
    const roomy = mac({ files, totalMemory: 64 * 1024 ** 3 })
    expect(await main(["use", "qwen3.6-35b-a3b"], roomy.deps)).toBe(0)
  })

  it("refuses the small model as the main one", async () => {
    const h = mac({ files })
    expect(await main(["use", "gemma-4-e4b"], h.deps)).toBe(1)
    expect(h.err[0]).toContain("cannot be both the main and the small model")
    expect(h.written).toEqual({})
  })
})

describe("llama launch --small", () => {
  it("verifies and starts the small profile on its own port, and no other file", async () => {
    const h = mac({
      files: { [SETTINGS]: `${SMALL_SET}EIDO_LLAMA_SMALL_PORT=18082\n` },
    })
    const done = main(["launch", "--small"], h.deps)
    await tick()
    const { args, process } = h.spawned[0] ?? fail()
    expect(args.slice(0, 7)).toEqual([
      "-m",
      E4B,
      "--jinja",
      "--host",
      "127.0.0.1",
      "--port",
      "18082",
    ])
    expect(args).not.toContain(MODEL)
    expect(h.out).toContain(`ok: ${E4B} sha256 ${E4B_SHA} (hashed in 1.0 s)`)
    h.stop()
    expect(await done).toBe(0)
    expect(process.killed).toEqual(["SIGTERM"])
  })

  it("does not start a file whose digest is not the pin's, and tries no other", async () => {
    const h = mac({ files: { [SETTINGS]: SMALL_SET } })
    h.deps.probe.sha256 = () => Promise.resolve("0".repeat(64))
    expect(await main(["launch", "--small"], h.deps)).toBe(1)
    expect(h.err[0]).toContain(`${E4B}: sha256 mismatch`)
    expect(h.spawned).toEqual([])
  })

  it("starts nothing when no small model is set, or when a hand-edited pair does not fit", async () => {
    const unset = mac()
    expect(await main(["launch", "--small"], unset.deps)).toBe(1)
    expect(unset.err[0]).toMatch(/^FAIL: no small model is set/)
    const tooBig = mac({
      files: {
        [SETTINGS]: `${SMALL_SET}EIDO_LLAMA_MODEL=qwen3.6-35b-a3b\n`,
      },
    })
    expect(await main(["launch", "--small"], tooBig.deps)).toBe(1)
    expect(tooBig.err[0]).toContain("do not fit in memory together")
    const clash = mac({
      files: { [SETTINGS]: `${SMALL_SET}EIDO_WEB_PORT=8082\n` },
    })
    expect(await main(["launch", "--small"], clash.deps)).toBe(1)
    expect(clash.err[0]).toMatch(/needs a port of its own/)
    for (const h of [unset, tooBig, clash]) expect(h.spawned).toEqual([])
  })

  it("leaves plain launch on the main model and its port", async () => {
    const h = mac({ files: { [SETTINGS]: SMALL_SET, [SMALL_PLIST]: "small" } })
    const done = main(["launch"], h.deps)
    await tick()
    const { args } = h.spawned[0] ?? fail()
    expect(args[1]).toBe(MODEL)
    expect(args[args.indexOf("--port") + 1]).toBe("8080")
    expect(h.files[SMALL_PLIST]).toBe("small")
    expect(h.requests).not.toContain("http://127.0.0.1:8082/health")
    h.stop()
    expect(await done).toBe(0)
  })

  it("rejects other arguments", async () => {
    const h = mac()
    expect(await main(["launch", "--smal"], h.deps)).toBe(2)
    expect(h.spawned).toEqual([])
  })
})

describe("a main model that cannot run beside the small one", () => {
  const QWEN_MAIN = {
    [SETTINGS]: `${SMALL_SET}EIDO_LLAMA_MODEL=qwen3.6-35b-a3b\n`,
    [QWEN]: "",
    [RECORD]: QWEN_PASS,
  }
  const SAME = {
    [SETTINGS]: `${SMALL_SET}EIDO_LLAMA_MODEL=gemma-4-e4b\n`,
  }
  const PROPS = {
    "/props": reply(200, {
      chat_template:
        "'<|turn>model\n' {% if messages[1].role == 'developer' %}",
    }),
  }
  const CHECK_QWEN = ["check-template", "--model", "qwen3.6-35b-a3b"]

  /** Runs `launch` until its server is up, then stops it. Returns the model file it loaded. */
  async function launched(h: ReturnType<typeof harness>) {
    const running = main(["launch"], h.deps)
    await tick()
    const file = h.spawned[0]?.args[1]
    h.stop()
    expect(await running).toBe(0)
    return file
  }

  /** A Mac whose small server answers on its port until launchd boots its agent out. */
  function withAgent(files: Record<string, string>) {
    const h = mac({
      files: { ...files, [SMALL_PLIST]: "small" },
      runs: { [BOOTOUT]: OK },
      http: PROPS,
    })
    let up = true
    const { run, fetch } = h.deps
    h.deps.run = async (command, args) => {
      const line = [command, ...args].join(" ")
      if (line === BOOTOUT) {
        // The main server must not load while the small one still holds its memory.
        expect(h.spawned).toEqual([])
        up = false
      }
      const result = await run(command, args)
      return line === SMALL_PRINT ? { ...OK, code: up ? 0 : 1 } : result
    }
    h.deps.fetch = (url, init) =>
      url.startsWith("http://127.0.0.1:8082/") && !up
        ? Promise.reject(new Error("ECONNREFUSED"))
        : fetch(url, init)
    return h
  }

  it.each([
    ["does not fit", QWEN_MAIN, QWEN, "do not fit in memory together"],
    ["is the same one", SAME, E4B, "cannot be both the main and the small"],
  ])(
    "starts, once the small agent is stopped for good, when it %s",
    async (_name, files, model, why) => {
      const h = withAgent(files)
      expect(await launched(h)).toBe(model)
      expect(h.ran).toContain(BOOTOUT)
      expect(h.removed).toEqual([SMALL_PLIST])
      expect(h.err).toEqual([])
      expect(h.out.find((line) => line.startsWith("note: "))).toContain(why)
      expect(h.out).toContain(
        "note: the main model comes first, so the small one is stopped"
      )
      // The setting stays, for status and the doctor to explain.
      expect(h.files[SETTINGS]).toBe(files[SETTINGS])
    }
  )

  it("starts beside a small model that is set but not running", async () => {
    const h = mac({ files: QWEN_MAIN, http: PROPS })
    const { fetch } = h.deps
    h.deps.fetch = (url, init) =>
      url.startsWith("http://127.0.0.1:8082/")
        ? Promise.reject(new Error("ECONNREFUSED"))
        : fetch(url, init)
    expect(await launched(h)).toBe(QWEN)
    expect(h.ran).not.toContain(BOOTOUT)
    expect(h.err).toEqual([])
  })

  it("leaves the small one running when its own file is not the pin's", async () => {
    const h = withAgent(QWEN_MAIN)
    h.deps.probe.sha256 = () => Promise.resolve("0".repeat(64))
    expect(await main(["launch"], h.deps)).toBe(1)
    expect(h.ran).not.toContain(BOOTOUT)
    expect(h.files[SMALL_PLIST]).toBe("small")
  })

  it("waits, and names what to stop, while a small server that is not launchd's still runs", async () => {
    const h = mac({ files: QWEN_MAIN })
    expect(await main(["launch"], h.deps)).toBe(1)
    expect(h.err[0]).toContain("do not fit in memory together")
    expect(h.err[1]).toBe(
      "FAIL: a server still answers on http://127.0.0.1:8082, the small model's port; stop llama launch --small where it runs"
    )
    expect(h.spawned).toEqual([])
  })

  it("is refused by check-template while the small one runs, and stops nothing", async () => {
    const cases: [Record<string, string>, string[], string][] = [
      [QWEN_MAIN, CHECK_QWEN, "do not fit in memory together"],
      [
        { [SETTINGS]: SMALL_SET },
        ["check-template", "--model", "gemma-4-e4b"],
        "cannot be both the main and the small model",
      ],
    ]
    for (const [files, args, why] of cases) {
      const h = mac({ files: { ...files, [SMALL_PLIST]: "small" } })
      expect(await main(args, h.deps)).toBe(1)
      expect(h.err[0]).toContain(why)
      expect(h.spawned).toEqual([])
      expect(h.ran).toEqual([])
    }
  })

  it("counts a small server that takes the request and never answers as running", async () => {
    const h = mac({ files: QWEN_MAIN, http: DOWN })
    const { fetch } = h.deps
    h.deps.fetch = (url, init) =>
      url === "http://127.0.0.1:8082/health"
        ? new Promise((_resolve, reject) => {
            const signal = init?.signal
            signal?.addEventListener("abort", () => {
              const reason: unknown = signal.reason
              if (reason instanceof Error) reject(reason)
            })
          })
        : fetch(url, init)
    expect(await main(CHECK_QWEN, h.deps)).toBe(1)
    expect(h.err[0]).toContain("do not fit in memory together")
  })
})

describe("the small model in llama list and status", () => {
  it("marks the small profile in list, and fails on an id that is not a profile", async () => {
    const h = mac({ files: { [SETTINGS]: SMALL_SET } })
    expect(await main(["list"], h.deps)).toBe(0)
    expect(h.out.filter((line) => /\bsmall$/.test(line))).toEqual([
      "  gemma-4-e4b: gemma-4-E4B-it Q4_0 (QAT), on disk, verified, default, small",
    ])
    const unknown = mac({
      files: { [SETTINGS]: "EIDO_LLAMA_SMALL_MODEL=nope\n" },
    })
    expect(await main(["list"], unknown.deps)).toBe(1)
    expect(unknown.err[0]).toMatch(/^FAIL: the small model "nope"/)
  })

  const lsof = (port: number) => `lsof -nP -iTCP:${port} -sTCP:LISTEN -Fpcn`
  const listening = (port: number) => ({
    ...OK,
    stdout: `p78\ncllama-server\nn127.0.0.1:${port}\n`,
  })

  it("reports the small server after the main one, and fails when it is down", async () => {
    const runs = {
      [PRINT]: { ...OK, stdout: "\tstate = running\n\tpid = 77\n" },
      [SMALL_PRINT]: { ...OK, stdout: "\tstate = running\n\tpid = 88\n" },
      [lsof(8080)]: listening(8080),
      [lsof(8082)]: listening(8082),
    }
    const h = mac({ files: { [SETTINGS]: SMALL_SET }, runs })
    expect(await main(["status"], h.deps)).toBe(0)
    expect(h.out.slice(3)).toEqual([
      "small model: gemma-4-e4b",
      `launchd: ${TARGET} state running, pid 88, runs unknown, last exit none`,
      "ok: port 8082 listens on loopback only: llama-server (pid 78) on 127.0.0.1",
      "ok: /health 200",
    ])
    expect(h.requests).toEqual([
      "http://127.0.0.1:8080/health",
      "http://127.0.0.1:8082/health",
    ])

    const down = mac({
      files: { [SETTINGS]: SMALL_SET },
      runs: { ...runs, [lsof(8082)]: { ...OK, code: 1 } },
    })
    expect(await main(["status"], down.deps)).toBe(1)
    expect(down.err).toEqual(["FAIL: nothing listens on port 8082"])
  })

  it("says that the small model cannot run beside the main one, and how to turn it off", async () => {
    const files = {
      [SETTINGS]: `${SMALL_SET}EIDO_LLAMA_MODEL=qwen3.6-35b-a3b\n`,
    }
    const runs = {
      [lsof(8080)]: listening(8080),
      [lsof(8082)]: listening(8082),
    }
    const stopped = mac({ files, runs })
    expect(await main(["status"], stopped.deps)).toBe(1)
    expect(stopped.err).toHaveLength(1)
    expect(stopped.err[0]).toMatch(
      /^FAIL: eido runs without the small model, since the main one comes first: qwen3\.6-35b-a3b .* do not fit in memory together: .* llama use --small --off$/
    )
    expect(stopped.out.at(-1)).toBe("small model: gemma-4-e4b")
    // Until the main launcher starts again, the small server can still be there.
    const running = mac({ files: { ...files, [SMALL_PLIST]: "small" }, runs })
    expect(await main(["status"], running.deps)).toBe(1)
    expect(running.requests).toContain("http://127.0.0.1:8082/health")
  })

  it("names an agent left behind by a setting cleared by hand", async () => {
    const h = mac({ files: { [SMALL_PLIST]: "small" } })
    await main(["status"], h.deps)
    expect(h.out.at(-1)).toBe(
      "note: com.eido.llama-server-small is installed but no small model is set; remove it with llama use --small --off"
    )
  })
})
