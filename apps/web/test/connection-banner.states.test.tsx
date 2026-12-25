// @vitest-environment happy-dom
import { afterEach, beforeEach, describe } from "vitest"
import { ConnectionBanner } from "../components/connection-banner"
import { ReachabilityProvider } from "../components/reachability"
import { forgetRun, rememberRun } from "../lib/update/watch"
import { reachabilityProbes } from "./fixtures/reachability"
import { describeStates } from "./render-states"

const banner = () => (
  <ReachabilityProvider>
    <ConnectionBanner />
  </ReachabilityProvider>
)

// Worked example of the state table: one row per designed state of the shell's banner.
describe("while this tab follows an update", () => {
  beforeEach(() => rememberRun(Date.now()))
  afterEach(forgetRun)

  describeStates("connection banner", [
    {
      state: "away, which is part of it",
      render: banner,
      fetch: reachabilityProbes.unreachable,
      role: "status",
      message: "eido is updating. This page comes back by itself.",
    },
    {
      state: "reachable",
      render: banner,
      fetch: reachabilityProbes.reachable,
      role: "status",
      message: null,
    },
  ])
})

describeStates("connection banner", [
  {
    state: "reachable",
    render: banner,
    fetch: reachabilityProbes.reachable,
    role: "status",
    message: null,
  },
  {
    state: "gate unreachable, network failure",
    render: banner,
    fetch: reachabilityProbes.unreachable,
    role: "status",
    message: "Can't reach eido. Check that Tailscale is connected.",
  },
  {
    state: "gate unreachable, probe returns 503",
    render: banner,
    fetch: reachabilityProbes.unhealthy,
    role: "status",
    message: "Can't reach eido. Check that Tailscale is connected.",
  },
])
