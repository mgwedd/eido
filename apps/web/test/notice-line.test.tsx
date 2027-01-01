// @vitest-environment happy-dom
import { fact, type StackUpdate } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { ConnectionBanner } from "@/components/connection-banner"
import { ReachabilityProvider } from "@/components/reachability"
import { NoticeLine } from "@/components/setup/notice-line"
import { ServerFactsProvider } from "@/components/things/server-facts"
import { putDefaultsOff } from "@/hooks/use-access-review"
import { BUILD_HEADER } from "@/lib/settings"
import { firstCard, setupWasShown } from "@/lib/setup/first-card"
import {
  cardPerTest,
  json,
  offline,
  refusal,
  stubGate,
  type Table,
} from "./card-harness"
import {
  changed,
  fresh,
  last,
  offer,
  problem,
  run,
  settled,
  setup,
  told,
  update,
} from "./fixtures/setup"

vi.mock("next/navigation", () => ({ usePathname: () => "/" }))
beforeEach(() => localStorage.clear())

const card = cardPerTest()
const show = async (table: Table, active?: "setup" | "day") => {
  const gate = stubGate(table)
  await card.render(<NoticeLine active={active} />)
  return gate
}

describe("the line at the chat's start", () => {
  test("says one thing and opens the card that has the rest", async () => {
    await show({ "/setup": json(fresh), "/update": json(update()) }, "day")
    expect(card.region("notice")).toBe("Four steps left to set up")
    expect(card.all("a").map((a) => a.getAttribute("href"))).toEqual([
      "/?open=setup",
    ])
  })

  test("says nothing the open card says already", async () => {
    await show({ "/setup": json(fresh), "/update": json(update()) }, "setup")
    expect(card.box().innerHTML).toBe("")
  })

  test("leaves the day its own question first, and speaks once that was put off", async () => {
    const broken = {
      ...setup({
        problems: [problem(), ...told(fact("access.defaults", "waiting"))],
      }),
    }
    await show({ "/setup": json(broken), "/update": json(update()) }, "day")
    expect(card.box().innerHTML).toBe("")
    putDefaultsOff()
    await card.render(<NoticeLine active="day" />)
    expect(card.region("notice")).toBe("The bridge is not running.")
  })

  test("says nothing when all is well", async () => {
    await show({ "/setup": json(settled), "/update": json(update()) })
    expect(card.box().innerHTML).toBe("")
  })

  test("still speaks when only one of the two answers", async () => {
    await show({
      "/setup": offline,
      "/update": json(update({ offer: offer() })),
    })
    expect(card.region("notice")).toBe("A newer eido is ready")
  })

  test("waits for both answers, so it never says one thing and then another", async () => {
    let answer: (response: Response) => void = () => undefined
    await show({
      "/setup": () =>
        new Promise<Response>((resolve) => {
          answer = resolve
        }),
      "/update": json(update({ offer: offer() })),
    })
    expect(card.box().innerHTML).toBe("")
    answer(Response.json(setup({ problems: [problem()] })))
    await card.until(() => card.region("notice") !== undefined, "no line came")
    expect(card.region("notice")).toBe("The bridge is not running.")
  })

  test("a part that is away for a restart is no news; one that stays away is", async () => {
    vi.useFakeTimers()
    const table: Table = {
      "/setup": json({ ...fresh, mac: "not-answering" }),
      "/update": json(update()),
    }
    await show(table)
    await card.pass(60_000)
    expect(card.box().innerHTML).toBe("")
    await card.pass(60_000)
    expect(card.region("notice")).toBe("Part of eido is not answering")
    table["/setup"] = json(settled)
    await card.pass(5_000)
    expect(card.box().innerHTML).toBe("")
  })

  test("goes by itself once what it said is over", async () => {
    vi.useFakeTimers()
    const table: Table = {
      "/setup": json(setup({ problems: [problem()] })),
      "/update": json(update({ run: run("building") })),
    }
    await show(table)
    expect(card.region("notice")).toBe("eido is updating")
    table["/update"] = json(update())
    await card.pass(5_000)
    expect(card.region("notice")).toBe("The bridge is not running.")
    table["/setup"] = json(settled)
    await card.pass(60_000)
    expect(card.box().innerHTML).toBe("")
  })
})

describe("what a page from before an update says of it", () => {
  const NOW = "b".repeat(40)
  const open = async (last: StackUpdate["last"], from: string) => {
    vi.stubEnv("NEXT_PUBLIC_APP_VERSION", "0.0.1")
    stubGate({
      "/healthz": () =>
        new Response(null, {
          status: 204,
          headers: { [BUILD_HEADER]: NOW.slice(0, 12) },
        }),
      "/setup": json(settled),
      "/update": json(update({ last })),
    })
    await card.render(
      <ReachabilityProvider>
        <ServerFactsProvider value={{ runningCommit: from, devPanel: false }}>
          <ConnectionBanner />
          <NoticeLine active={undefined} />
        </ServerFactsProvider>
      </ReachabilityProvider>
    )
  }
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test("is said once: first that it can load the new app, then what is new", async () => {
    await open(last(), "a".repeat(40))
    expect(card.text()).toBe("eido was updated.Reload")
    await card.render(null)
    await open(last(), NOW)
    expect(card.text()).toBe("eido is updated. See what's new")
  })

  test("never hides that an update did not go in", async () => {
    await open(last({ result: "stuck", why: "disk_full" }), "a".repeat(40))
    expect(card.region("notice")).toBe("The last update did not go in")
  })
})

describe("the first card of a new chat", () => {
  test("is the guided setup, once on a device, while something is left", async () => {
    stubGate({ "/setup": json(fresh) })
    expect(setupWasShown()).toBe(false)
    expect(await firstCard()).toBe("setup")
    expect(setupWasShown()).toBe(true)
  })

  test("is the day for an owner of long standing, whatever an update asks", async () => {
    stubGate({ "/setup": json(changed) })
    expect(await firstCard()).toBe("day")
  })

  test("is the day when nothing is left", async () => {
    stubGate({ "/setup": json(settled) })
    expect(await firstCard()).toBe("day")
    expect(setupWasShown()).toBe(true)
  })

  test.each([
    ["away", offline],
    ["refusing", () => refusal(401, "unauthenticated")],
    ["half there", json({ ...changed, mac: "not-answering" })],
  ])(
    "is the day while the Mac is %s, and setup is tried again",
    async (_, answer) => {
      stubGate({ "/setup": answer })
      expect(await firstCard()).toBe("day")
      expect(setupWasShown()).toBe(false)
    }
  )

  test("is the day where the browser keeps nothing, or it would open every time", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked")
      },
    })
    expect(setupWasShown()).toBe(true)
  })
})
