// @vitest-environment happy-dom
import NamesCard from "../components/names/names-card"
import { accessView } from "./fixtures/access"
import { standIns } from "./fixtures/names"
import { json, stubOwnerGate } from "./owner-gate"
import { describeStates } from "./render-states"
import { waitUntil } from "./wait-until"

const says = (text: string) => (view: HTMLElement) =>
  waitUntil(
    () => view.textContent.includes(text),
    `the card never said "${text}"`
  )
/** The part under one heading. */
const part = (title: string) => (view: HTMLElement) => {
  for (const section of view.querySelectorAll("section"))
    if (section.querySelector("h3")?.textContent === title)
      section.dataset["part"] = title
  return Promise.resolve()
}
const SHOWN = '[data-part="Always shown"]'
const HIDDEN = '[data-part="Stand-ins"]'

const answering =
  (answers: Parameters<typeof stubOwnerGate>[0], find?: string) => () => {
    stubOwnerGate({
      "/access": json(200, accessView()),
      "/stand-ins/find": json(200, standIns([])),
      ...answers,
    })
    return <NamesCard params={find === undefined ? {} : { find }} size="full" />
  }

describeStates("Hidden names", [
  {
    state: "loading",
    render: () => <NamesCard params={{}} size="full" />,
    role: "status",
    message: "Loading whose name always shows…",
  },
  {
    state: "loading who is hidden",
    render: () => <NamesCard params={{}} size="full" />,
    interact: part("Stand-ins"),
    role: "status",
    selector: `${HIDDEN} [role=status]`,
    message: "Loading the stand-ins…",
  },
  {
    state: "gate unreachable",
    render: () => <NamesCard params={{}} size="full" />,
    fetch: { kind: "network-failure" },
    settle: says("No answer"),
    role: "alert",
    message: "No answer from your Mac. Check that Tailscale is connected.",
  },
  {
    state: "signed out",
    render: () => <NamesCard params={{}} size="full" />,
    fetch: { kind: "response", status: 401 },
    settle: says("Your session"),
    role: "alert",
    message: "Your session ended.",
  },
  {
    state: "a Mac from before the stand-ins",
    render: answering({
      "/stand-ins/find": json(404, {
        code: "not_found",
        message: "no such route",
      }),
    }),
    settle: says("out of date"),
    role: "alert",
    message: "eido on your Mac is out of date. Update it to see who is hidden.",
  },
  {
    state: "nobody yet, in either list",
    render: answering({}),
    settle: says("Nobody yet."),
    interact: part("Always shown"),
    role: "status",
    selector: `${SHOWN} [role=status]`,
    message: "Nobody yet.",
  },
  {
    state: "nobody hidden",
    render: answering({}),
    settle: says("Nobody has one"),
    interact: part("Stand-ins"),
    role: "status",
    selector: `${HIDDEN} [role=status]`,
    message: "Nobody has one yet.",
  },
  {
    state: "nobody found",
    render: answering({}, "KQR99"),
    settle: says("Nobody found"),
    interact: part("Stand-ins"),
    role: "status",
    selector: `${HIDDEN} [role=status]`,
    message: "Nobody found for “KQR99”.",
  },
  {
    state: "keychain locked",
    render: answering({
      "/stand-ins/find": json(200, standIns([], { readable: false })),
    }),
    settle: says("keychain"),
    role: "alert",
    message:
      "The keychain on your Mac is locked, so nobody can be looked up. Unlock your Mac, then try again. If that doesn't help, start over below.",
  },
  {
    state: "the hidden cannot be read",
    render: answering({ "/stand-ins/find": json(503, {}) }),
    settle: says("could not be read"),
    role: "alert",
    message: "The stand-ins could not be read.",
  },
  {
    state: "the rules cannot be read",
    render: answering({ "/access": json(500, {}) }),
    settle: says("could not be read"),
    role: "alert",
    message: "The access rules could not be read.",
  },
  {
    state: "rules that could not be checked",
    render: answering({
      "/access": json(200, accessView({ verified: false })),
    }),
    settle: says("could not check"),
    role: "alert",
    message:
      "eido could not check your access rules, so nothing leaves your Mac. Sign them again first.",
  },
])
