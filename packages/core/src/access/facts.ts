import type { GateAssistantLookFacts } from "@eido/schemas"
import type { AccessUnit } from "./units"

type Fact = GateAssistantLookFacts["items"][number]

/** Who an item is from and what it is part of, as the gate is told: facts and no content. */
export const factsOf = ({
  id,
  addresses,
  others,
  senderKinds,
  within,
}: AccessUnit): Pick<
  Fact,
  "id" | "addresses" | "others" | "senderKinds" | "partOf"
> => ({
  id,
  addresses: [...addresses],
  ...(others.length === 0 ? {} : { others: [...others] }),
  ...(senderKinds === undefined ? {} : { senderKinds: [...senderKinds] }),
  ...(within === undefined ? {} : { partOf: within.id }),
})
