// @vitest-environment happy-dom
import { vi } from "vitest"
import { BankAccounts } from "../components/bank-accounts"
import {
  accountList,
  businessCard,
  checking,
  household,
  savings,
  studio,
} from "./fixtures/simplefin-accounts"
import { describeStates } from "./render-states"

type Answer = () => Promise<Response>

const json =
  (body: unknown): Answer =>
  () =>
    Promise.resolve(new Response(JSON.stringify(body)))

/** Stubs core's accounts and entities routes, then renders the section. */
const section =
  (
    accounts: Answer,
    entities: Answer = json({ entities: [household, studio] })
  ) =>
  () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) =>
        input.endsWith("/entities") ? entities() : accounts()
      )
    )
    return <BankAccounts onMore={() => undefined} />
  }

describeStates("Bank accounts", [
  {
    state: "loading",
    render: section(() => new Promise<Response>(() => undefined)),
    role: "status",
    message: "Loading bank accounts…",
  },
  {
    state: "empty",
    render: section(json(accountList())),
    role: "status",
    message: "No accounts yet.",
  },
  {
    state: "some unassigned",
    render: section(json(accountList(checking, savings, businessCard))),
    role: "status",
    message:
      "1 account needs a choice. Until then its transactions are not kept.",
  },
  {
    state: "no entities",
    render: section(json(accountList(businessCard)), json({ entities: [] })),
    role: "status",
    message: "Add a business first, then choose what each account counts as.",
  },
  {
    state: "read failed",
    render: section(() => Promise.resolve(new Response("{}", { status: 500 }))),
    role: "alert",
    message: "Could not read the bank accounts.",
  },
  {
    state: "core unreachable",
    render: section(() => Promise.reject(new TypeError("network"))),
    role: "status",
    message: "Offline. Bank accounts are not stored on this device.",
  },
])
