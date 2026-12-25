// @vitest-environment happy-dom
import { InferenceBody } from "../components/inference-body"
import { fromRoutes } from "../lib/admin/inference"
import { describeStates } from "./render-states"
import { capabilities, noHandlers, ready, routes } from "./fixtures/inference"

const draft = fromRoutes(routes)
const summaries = draft[0]

const body = (
  state: Parameters<typeof InferenceBody>[0]["state"],
  mobile = false
) => <InferenceBody state={state} mobile={mobile} handlers={noHandlers} />

describeStates("Admin Inference page states", [
  {
    state: "loading: the routing list and its pickers are being read",
    render: () => body({ status: "loading" }),
    role: "status",
    message: "Loading routes…",
  },
  {
    state: "gate unreachable",
    render: () => body({ status: "unreachable" }),
    role: "alert",
    message: "No answer from your Mac. Check that Tailscale is connected.",
  },
  {
    state: "error: the gate answered with something unusable",
    render: () => body({ status: "error" }),
    role: "alert",
    message: "The routes could not be read.",
  },
  {
    state: "empty: no buckets, every request is local",
    render: () => body(ready({ saved: [], draft: [] })),
    role: "status",
    message: "Everything runs on this Mac",
  },
  {
    state: "populated on desktop: the key card is quiet",
    render: () => body(ready({ selected: summaries?.key ?? null })),
    role: "status",
    message: null,
  },
  {
    state: "populated on phone: the key card is quiet",
    render: () => body(ready(), true),
    role: "status",
    message: null,
  },
  {
    state: "saved: the signed list is live",
    render: () => body(ready({ sign: { phase: "saved" } })),
    role: "status",
    message: "Routes saved. They apply to the next request.",
  },
  {
    state: "saved is not claimed while the list is edited again",
    render: () =>
      body(
        ready({
          sign: { phase: "saved" },
          draft: draft.slice(1),
        })
      ),
    role: "status",
    message: null,
  },
  {
    state: "another list came in force: the edit is still there to look at",
    render: () =>
      body(ready({ sign: { phase: "stale" }, draft: draft.slice(1) })),
    role: "alert",
    message:
      "The routes changed somewhere else, so nothing was saved. Look at your change again.",
  },
  {
    state: "another list came in force, and it is what was wanted",
    render: () => body(ready({ sign: { phase: "stale" } })),
    role: "alert",
    message: "The routes changed somewhere else. Your change is in them.",
  },
  {
    state: "sign refused: the gate's reason, with the list unchanged",
    render: () =>
      body(
        ready({
          sign: {
            phase: "refused",
            message:
              "Not saved: your passkey was not accepted. Nothing changed.",
          },
        })
      ),
    role: "alert",
    message: "Not saved: your passkey was not accepted. Nothing changed.",
  },
  {
    state: "key saved",
    render: () =>
      body(
        ready({
          keys: {
            vendor: null,
            busy: false,
            notice: { role: "status", text: "OpenAI key saved." },
          },
        })
      ),
    role: "status",
    message: "OpenAI key saved.",
  },
  {
    state: "key refused",
    render: () =>
      body(
        ready({
          keys: {
            vendor: null,
            busy: false,
            notice: {
              role: "alert",
              text: "Key not saved: your passkey was not accepted. The field is cleared; type it again.",
            },
          },
        })
      ),
    role: "alert",
    message:
      "Key not saved: your passkey was not accepted. The field is cleared; type it again.",
  },
  {
    state: "a vendor bucket with no key: the editor says where requests go",
    render: () =>
      body(
        ready({
          capabilities: {
            ...capabilities,
            keys: capabilities.keys.map((key) => ({ ...key, set: false })),
          },
          selected: summaries?.key ?? null,
          editor: {
            bucket: {
              key: "new-1",
              name: "Extraction",
              kinds: ["extraction.fields"],
              maxInputTokens: "",
              provider: {
                vendor: "openai",
                model: "model-1",
                headroomProxy: false,
              },
              steps: [],
            },
            isNew: false,
            showErrors: false,
          },
        })
      ),
    role: "status",
    message:
      "No OpenAI key is set. Requests fall through to the local model until you set one.",
  },
])
