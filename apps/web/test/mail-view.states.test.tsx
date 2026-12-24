// @vitest-environment happy-dom
import { afterEach, beforeEach, vi } from "vitest"
import { MailDetail } from "@/components/mail-detail"
import { MailView } from "@/components/mail-view"
import type { OpenItem } from "@/lib/mail/open-item"
import type { CoreApiPreparedReplies } from "@eido/schemas"
import {
  emptyList,
  groupReply,
  MAIL_NOW,
  mailList,
  preparedRoof,
  replyIntent,
  roofPreparation,
  roofReply,
} from "./fixtures/mail"
import { coreError, prepared, stubMail } from "./mail-server"
import { describeStates } from "./render-states"
import { waitUntil } from "./wait-until"

vi.mock("next/link", () => ({ default: "a" }))
vi.mock("next/navigation", () => ({
  usePathname: () => "/mail",
  useRouter: () => ({ push: () => {} }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}))

beforeEach(() => {
  vi.useFakeTimers({ now: MAIL_NOW, toFake: ["Date"] })
})
afterEach(() => {
  vi.useRealTimers()
  window.history.replaceState(null, "", "/")
})

type Routes = Parameters<typeof stubMail>[0]

const view =
  (routes: Routes, url = "/mail") =>
  () => {
    window.history.replaceState(null, "", url)
    stubMail(routes)
    return <MailView />
  }

const until = (text: string) => (container: HTMLElement) =>
  waitUntil(
    () => (container.textContent ?? "").includes(text),
    `"${text}" never came`
  )

/** The region a person sees: the phishing check has its own, silent one. */
const SHOWN = "[role=status]:not(.sr-only)"
const LIST = '[aria-label="Mail list"]'

describeStates("the Mail list", [
  {
    state: "loading",
    render: view({ "GET /api/core/mail": "never" }),
    role: "status",
    selector: `${LIST} [role=status]`,
    message: "Loading your mail…",
  },
  {
    state: "populated",
    render: view({}),
    settle: until("Dana Roofer"),
    role: "status",
    selector: `${LIST} [role=status]`,
    message: "4 to answer, 1 from people, 1 with a date, 18 others",
  },
  {
    state: "empty",
    render: view({ "GET /api/core/mail": emptyList }),
    settle: until("No mail since"),
    role: "status",
    selector: "[data-mail-empty]",
    message: "No mail since Nov 9.",
  },
  {
    state: "nothing indexed at all",
    render: view({ "GET /api/core/mail": { ...emptyList, since: null } }),
    settle: until("No mail yet"),
    role: "status",
    selector: "[data-mail-empty]",
    message: "No mail yet.",
  },
  {
    state: "no match",
    render: view({ "GET /api/core/mail": emptyList }, "/mail?q=zebra"),
    settle: until("Clear the search"),
    role: "status",
    selector: "[data-mail-empty]",
    message: "No mail matches.",
  },
  {
    state: "error",
    render: view({ "GET /api/core/mail": coreError(500, "internal") }),
    settle: until("Could not load"),
    role: "alert",
    message: "Could not load your mail.",
  },
  {
    state: "core unreachable",
    render: view({ "GET /api/core/mail": "down" }),
    settle: until("reach Eido"),
    role: "alert",
    message: "Can't reach Eido. Check that Tailscale is connected.",
  },
])

type Prepared = CoreApiPreparedReplies["replies"][number]

const detail =
  (item: OpenItem, reply: Partial<Prepared> = {}, routes: Routes = {}) =>
  () => {
    stubMail({
      "GET /api/core/replies/prepared": {
        replies: [{ ...preparedRoof, ...reply }],
      },
      ...routes,
    })
    return (
      <MailDetail
        item={item}
        signing={{ offline: false, enrolled: true }}
        accounts={mailList.accounts}
        from="/mail"
        now={MAIL_NOW}
        onBack={() => {}}
        onChanged={() => {}}
      />
    )
  }

const owed: OpenItem = { group: "reply", reply: roofReply }
const live = (
  kind: "email.reply" | "email.draft",
  state: "pending" | "executed"
): OpenItem => ({
  group: "reply",
  reply: {
    ...roofReply,
    live: {
      intentId: "i-1",
      kind,
      tier: "approval",
      state,
    },
  },
})

describeStates("an owed reply", [
  {
    state: "loading",
    render: detail(owed, {}, { "GET /api/core/replies/prepared": "never" }),
    role: "status",
    selector: "[aria-busy=true] [role=status]",
    message: "Loading the reply…",
  },
  {
    state: "ready, with a gap to fill in",
    render: detail(owed),
    settle: until("Fill in first"),
    role: "status",
    selector: SHOWN,
    message: "Fill in first: add day",
  },
  {
    state: "preparing",
    render: detail(owed, { state: "preparing", preparation: null }),
    settle: until("Preparing drafts"),
    role: "status",
    selector: SHOWN,
    message: "Preparing drafts…",
  },
  {
    state: "failed",
    render: detail(owed, {
      state: "failed",
      preparation: null,
      failure: { reason: "model_error", willRetry: true },
    }),
    settle: until("No drafts"),
    role: "alert",
    message: "No drafts: the local model could not run. Eido will try again.",
  },
  {
    state: "out of date",
    render: detail(owed, {
      preparation: { ...roofPreparation, outOfDate: true },
    }),
    settle: until("newer message"),
    role: "status",
    selector: SHOWN,
    message: "A newer message came after these drafts were written.",
  },
  {
    state: "copy only",
    render: detail(
      { group: "reply", reply: groupReply },
      {
        obligationId: 15,
        preparation: {
          ...roofPreparation,
          to: null,
          copyOnly: "group",
          options: [{ outcome: "Yes", body: "I can.", gaps: [] }],
        },
      }
    ),
    settle: until("I can."),
    role: "status",
    selector: SHOWN,
    message: "Group conversation: copy the reply and send it yourself.",
  },
  {
    state: "waiting for approval",
    render: detail(
      live("email.reply", "pending"),
      {},
      {
        "POST /api/gate/approvals/i-1/nonce": prepared(
          "i-1",
          replyIntent("An older reply.")
        ),
      }
    ),
    settle: until("An older reply."),
    role: "status",
    selector: SHOWN,
    message: "Reply waiting for your approval",
  },
  {
    state: "sent",
    render: detail(live("email.reply", "executed")),
    settle: until("Sent."),
    role: "status",
    selector: SHOWN,
    message: "Sent.",
  },
  {
    state: "saved",
    render: detail(live("email.draft", "executed")),
    settle: until("Saved as"),
    role: "status",
    selector: SHOWN,
    message: "Saved as a draft in your mailbox.",
  },
  {
    state: "core unreachable",
    render: detail(owed, {}, { "GET /api/core/replies/prepared": "down" }),
    settle: until("did not load"),
    role: "alert",
    message: "Can't reach Eido. The drafts did not load.",
  },
])

const row = mailList.people[0]
if (row === undefined) throw new Error("the fixture lost its people")
const thread: OpenItem = { group: "row", row }

describeStates("a thread with nothing prepared", [
  {
    state: "loading",
    render: detail(thread, {}, { "GET /api/core/mail/thread": "never" }),
    role: "status",
    message: "Loading the messages…",
  },
  {
    state: "gone",
    render: detail(
      thread,
      {},
      {
        "GET /api/core/mail/thread": coreError(404, "not_found"),
      }
    ),
    settle: until("gone"),
    role: "alert",
    message: "These messages are gone.",
  },
  {
    state: "error",
    render: detail(
      thread,
      {},
      {
        "GET /api/core/mail/thread": coreError(500, "internal"),
      }
    ),
    settle: until("Could not load"),
    role: "alert",
    message: "Could not load the messages.",
  },
  {
    state: "core unreachable",
    render: detail(thread, {}, { "GET /api/core/mail/thread": "down" }),
    settle: until("did not load"),
    role: "alert",
    message: "Can't reach Eido. The messages did not load.",
  },
])
