"use client"

import { Plus } from "lucide-react"

import type { GateAccessGroup, GateAccessRules } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { Exact } from "@/components/exact"
import { CardFoot, ListNote, OpenButton } from "@/components/list-parts"
import type { ThingSize } from "@/components/things/context"
import { ThingRow, ThingRows } from "@/components/things/marks"
import { shownGroups } from "@/lib/names/shown"
import type { ThingParams } from "@/lib/things"

/** How many rows of a list the card shows itself. */
export const CARD_ROWS = 5

/** Gives a button that comes back after a cancelled form the focus that was in it. */
export const takeFocus = (button: HTMLButtonElement | null) => button?.focus()

/** The people and companies whose real name always shows. Hiding one again is a tap. */
export function ShownNames({
  rules,
  size,
  params,
  needsPasskey,
  busy,
  back,
  onHide,
  onAdd,
}: {
  rules: GateAccessRules
  size: ThingSize
  params: ThingParams
  /** The group the gate would not hide without the passkey. */
  needsPasskey: string | null
  /** The step under way in the card. */
  busy: string | null
  /** The form for adding someone was just cancelled, so the focus goes back. */
  back: boolean
  onHide: (group: GateAccessGroup) => Promise<void>
  /** Absent while a name is being added. */
  onAdd?: () => void
}) {
  const groups = shownGroups(rules)
  const rows = size === "card" ? groups.slice(0, CARD_ROWS) : groups
  const rest = groups.length - rows.length
  return (
    <>
      {groups.length === 0 ? (
        <ListNote>Nobody yet.</ListNote>
      ) : (
        <ThingRows aria-label="Always shown">
          {rows.map((group) => (
            <li key={group.id}>
              <ThingRow
                title={<Exact>{group.name}</Exact>}
                detail={<Exact>{group.match.join(", ")}</Exact>}
              >
                <ConfirmButton
                  strength={needsPasskey === group.id ? "passkey" : "tap"}
                  action="Hide again"
                  aria-label={`Hide again: ${group.name}`}
                  variant="outline"
                  busy={busy === group.id}
                  disabled={busy !== null}
                  // With the passkey's name in it, it takes two lines beside the row.
                  className="h-auto min-h-11 max-w-40 whitespace-normal"
                  onConfirm={() => onHide(group)}
                />
              </ThingRow>
            </li>
          ))}
        </ThingRows>
      )}
      {rest === 0 ? null : (
        <CardFoot>
          <OpenButton kind="names" params={params}>
            {rest} more always shown
          </OpenButton>
        </CardFoot>
      )}
      {onAdd === undefined ? null : (
        <Button
          {...(back ? { ref: takeFocus } : {})}
          variant="outline"
          className="min-h-11 self-start"
          disabled={busy !== null}
          onClick={onAdd}
        >
          <Plus aria-hidden />
          Add someone
        </Button>
      )}
    </>
  )
}
