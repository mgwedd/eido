// @vitest-environment happy-dom
import { ModelsBody } from "../components/admin-model-view"
import {
  fetchFailed,
  fetchRunning,
  gemma,
  gptOss,
  modelList,
  qwen,
} from "./fixtures/admin-model"
import { describeStates } from "./render-states"

type State = Parameters<typeof ModelsBody>[0]["state"]
const body = (state: State) => () => (
  <ModelsBody
    state={state}
    onRetry={() => undefined}
    onUse={() => undefined}
    onFetch={() => undefined}
  />
)

describeStates("Admin Model", [
  {
    state: "loading",
    render: body({ status: "loading" }),
    role: "status",
    message: "Loading models…",
  },
  {
    state: "populated",
    render: body({ status: "ready", list: modelList, tasks: [] }),
    role: "status",
    message: "3 models",
  },
  {
    state: "no models",
    render: body({
      status: "ready",
      list: { active: gemma.id, profiles: [] },
      tasks: [],
    }),
    role: "status",
    message: "No models are set up. On the Mac, run pnpm stack:setup.",
  },
  {
    state: "fetching",
    render: body({
      status: "ready",
      list: modelList,
      tasks: [fetchRunning],
    }),
    role: "status",
    selector: '[data-slot="fetch-progress"]',
    message: "6.2 of 12.1 GB",
  },
  {
    state: "fetch failed",
    render: body({
      status: "ready",
      list: modelList,
      tasks: [fetchFailed],
    }),
    role: "alert",
    message: "Fetch failed: the download stopped at 3.4 GB. Nothing was kept.",
  },
  {
    state: "switching",
    render: body({
      status: "ready",
      list: modelList,
      tasks: [],
      switching: qwen.id,
    }),
    role: "status",
    message: "Switching to Qwen3.6 35B A3B. Questions wait until it answers.",
  },
  {
    state: "supervisor down",
    render: body({ status: "supervisor-down" }),
    role: "alert",
    message:
      "eido cannot start, stop or change its parts right now. On the Mac, run pnpm stack:status.",
  },
  {
    state: "error",
    render: body({ status: "error" }),
    role: "alert",
    message: "The models could not be read.",
  },
  {
    state: "gate unreachable",
    render: body({ status: "unreachable" }),
    role: "alert",
    message: "No answer from your Mac. Check that Tailscale is connected.",
  },
  {
    state: "action refused",
    render: body({
      status: "ready",
      list: { active: gemma.id, profiles: [gemma, gptOss] },
      tasks: [],
      notice:
        "Something else is starting or stopping. Try again when it finishes.",
    }),
    role: "alert",
    message:
      "Something else is starting or stopping. Try again when it finishes.",
  },
])
