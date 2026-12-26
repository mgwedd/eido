"use client"

import * as React from "react"
import { Search } from "lucide-react"

import {
  isListed,
  type GateAccessRules,
  type GateStandIns,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@eido/ui/components/input-group"
import { Exact } from "@/components/exact"
import { CardFoot, ListNote, OpenButton } from "@/components/list-parts"
import { CARD_ROWS, takeFocus } from "@/components/names/shown-names"
import type { ThingSize } from "@/components/things/context"
import { ThingRow, ThingRows } from "@/components/things/marks"
import { matchEntry } from "@/lib/access/group-draft"
import type { HiddenPerson } from "@/lib/names/api"
import { readerName } from "@/lib/names/shown"
import type { ThingParams } from "@/lib/things"

/** Finds a person by the stand-in a reader wrote, or by part of a name or an address. */
export function NameSearch({
  find,
  onFind,
}: {
  find: string
  onFind: (find: string) => void
}) {
  const [typed, setTyped] = React.useState(find)
  return (
    <form
      role="search"
      onSubmit={(event) => {
        event.preventDefault()
        onFind(typed.trim())
      }}
    >
      <InputGroup className="h-11">
        <InputGroupAddon>
          <Search aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          enterKeyHint="search"
          aria-label="Find a stand-in, a name or an address"
          placeholder="Stand-in, name or address"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          maxLength={200}
          value={typed}
          onChange={(event) => {
            const next = event.currentTarget.value
            setTyped(next)
            // An emptied box shows the newest again.
            if (next === "") onFind("")
          }}
        />
      </InputGroup>
    </form>
  )
}

export const rowId = ({ party, standIn }: HiddenPerson) => `${party} ${standIn}`

/** Who stands behind each stand-in, newest first. */
export function HiddenNames({
  found,
  find,
  rules,
  size,
  params,
  busy,
  adding,
  back,
  renderForm,
  onAdd,
}: {
  found: GateStandIns
  /** What was looked for; empty for the newest. */
  find: string
  /** Absent while no name can be added to them. */
  rules?: GateAccessRules
  size: ThingSize
  params: ThingParams
  busy: boolean
  /** The row whose name is being added. */
  adding: string | null
  /** The row whose form was just cancelled, where the focus goes back to. */
  back: string | null
  /** What is under a row: the form for its name, or what became of it. */
  renderForm: (person: HiddenPerson) => React.ReactNode
  onAdd: (person: HiddenPerson) => void
}) {
  const { people, more } = found
  if (people.length === 0)
    return (
      <ListNote>
        {find === "" ? "Nobody has one yet." : `Nobody found for “${find}”.`}
      </ListNote>
    )
  const rows = size === "card" ? people.slice(0, CARD_ROWS) : people
  const rest = people.length - rows.length
  return (
    <>
      <ThingRows aria-label="Stand-ins">
        {rows.map((person) => {
          const { party, standIn, name, address } = person
          const who = name ?? address ?? "No name to show"
          const id = rowId(person)
          return (
            <li key={id}>
              <ThingRow
                title={<Exact>{who}</Exact>}
                detail={
                  <>
                    {name === undefined || address === undefined ? null : (
                      <span className="block">
                        <Exact>{address}</Exact>
                      </span>
                    )}
                    <span className="block">
                      {readerName(party)} knows them as{" "}
                      <span className="font-mono">{standIn}</span>
                    </span>
                  </>
                }
              >
                {rules === undefined ? null : isListed([rules], person) ? (
                  <span className="shrink-0 text-sm text-muted-foreground">
                    Always shown
                  </span>
                ) : address === undefined ||
                  matchEntry(address) === undefined ||
                  adding === id ? null : (
                  <Button
                    {...(back === id ? { ref: takeFocus } : {})}
                    variant="outline"
                    className="min-h-11"
                    aria-label={`Always show ${who}`}
                    disabled={busy}
                    onClick={() => onAdd(person)}
                  >
                    Always show
                  </Button>
                )}
              </ThingRow>
              {renderForm(person)}
            </li>
          )
        })}
      </ThingRows>
      {rest > 0 ? (
        <CardFoot>
          <OpenButton kind="names" params={params}>
            {more ? "Over " : ""}
            {rest} more
          </OpenButton>
        </CardFoot>
      ) : more ? (
        <ListNote>There are more. Search to find someone.</ListNote>
      ) : null}
    </>
  )
}
