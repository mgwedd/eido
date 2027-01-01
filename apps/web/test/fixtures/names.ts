import type { GateAccessGroup, GateStandIns } from "@eido/schemas"
import type { HiddenPerson } from "../../lib/names/api"

/** Made-up people, as Claude knows them. */
export const DANA: HiddenPerson = {
  party: "claude",
  standIn: "[Person KQR21]",
  name: "Dana Whitlock",
  address: "dana@yard.example",
}
export const AVERY: HiddenPerson = {
  party: "claude",
  standIn: "[Person KQR13]",
  address: "+15550100123",
}
/** Someone a bank line named, with no address to know them by. */
export const TEO: HiddenPerson = {
  party: "claude",
  standIn: "[Person KQR37]",
  name: "Teo Marsh",
}

export const standIns = (
  people: HiddenPerson[] = [DANA, AVERY],
  over: Partial<GateStandIns> = {}
): GateStandIns => ({ readable: true, more: false, people, ...over })

const group = (
  over: Pick<GateAccessGroup, "id" | "kind" | "name" | "match"> &
    Partial<GateAccessGroup>
): GateAccessGroup => ({ about: "", areas: [], ...over })

/** Added on the card, and named by no line. */
export const SHOWN_MARINA = group({
  id: "shown-blue-heron-marina",
  kind: "company",
  name: "Blue Heron Marina",
  match: ["blueheron.example"],
  showName: true,
})
/** Drawn in the access rules, with two ways to reach them. */
export const DRAWN_DANA = group({
  id: "dana",
  kind: "person",
  name: "Dana W",
  match: ["dana@yard.example", "+15550100777"],
})
