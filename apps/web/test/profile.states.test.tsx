// @vitest-environment happy-dom
import { act } from "react"
import { TooltipProvider } from "@eido/ui/components/tooltip"
import { ProfileBody } from "../components/profile-view"
import type { ProfilePageData } from "../lib/profile"
import {
  driveAccount,
  noEntities,
  populated,
  calendarToRental,
  gmailToPersonal,
  personal,
} from "./fixtures/profile"
import { describeStates } from "./render-states"

type State = Parameters<typeof ProfileBody>[0]["state"]
const body = (state: State) => () => (
  <TooltipProvider>
    <ProfileBody state={state} onRetry={() => undefined} />
  </TooltipProvider>
)
const ready = (data: ProfilePageData): State => ({ status: "ready", data })

const chooseRental = async (container: HTMLElement) => {
  container
    .querySelector<HTMLElement>(
      '[data-slot="default-entity"] [role="combobox"]'
    )
    ?.click()
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  ;[...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((option) => option.textContent === "Rental")
    ?.click()
}

describeStates("Profile", [
  {
    state: "loading",
    render: body({ status: "loading" }),
    role: "status",
    message: "Loading your profile…",
  },
  {
    state: "gate unreachable (data store down)",
    render: body({ status: "unreachable" }),
    role: "alert",
    message: "Could not reach the data store.",
  },
  {
    state: "no entities",
    render: body(ready(noEntities)),
    role: "status",
    selector: '[data-slot="entities-status"]',
    message: "No businesses yet.",
  },
  {
    state: "populated",
    render: body(ready(populated)),
    role: "status",
    selector: '[data-slot="entities-status"]',
    message: "2 businesses",
  },
  {
    state: "one entity",
    render: body(
      ready({
        ...populated,
        entities: [personal],
        assignments: [gmailToPersonal],
      })
    ),
    role: "status",
    selector: '[data-slot="entities-status"]',
    message: "1 business",
  },
  {
    state: "unassigned account",
    render: body(
      ready({
        ...populated,
        assignments: [calendarToRental],
        accounts: [driveAccount],
      })
    ),
    role: "status",
    selector: '[data-slot="unassigned"]',
    message: "Accounts of no businessDrive · sam@drive.example.invalid",
  },
  {
    state: "default entity: none set",
    render: body(ready(populated)),
    role: "status",
    selector: '[data-slot="default-entity-status"]',
    message: "No default business",
  },
  {
    state: "default entity: set",
    render: body(ready({ ...populated, defaultEntityId: personal.id })),
    role: "status",
    selector: '[data-slot="default-entity-status"]',
    message: "Default business: Personal",
  },
  {
    state: "default entity: saving",
    render: body(ready(populated)),
    interact: chooseRental,
    role: "status",
    selector: '[data-slot="default-entity-status"]',
    message: "Saving default business…",
  },
  {
    state: "default entity: error",
    render: body(ready(populated)),
    fetch: { kind: "response", status: 500 },
    interact: chooseRental,
    role: "alert",
    selector: '[data-slot="default-entity-error"]',
    message: "Not saved. Retry.",
  },
])
