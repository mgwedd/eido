"use client"

import * as React from "react"

import { Button } from "@eido/ui/components/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@eido/ui/components/select"
import { useOpenThing } from "@/components/things/context"
import {
  FIELD_MESSAGES,
  loadEntityChoice,
  saveDefaultEntity,
  type EntityChoice,
} from "@/lib/profile"

type Loaded =
  | { status: "loading" }
  | { status: "unavailable" }
  | { status: "ready"; choice: EntityChoice }

/**
 * The owner's question when a connector has no entity: what its accounts count
 * as, Personal or one of the businesses. The pick is the owner's alone; it is saved as the default
 * entity through core, and no model reply decides it.
 */
export function EntityQuestion({ connector }: { connector: string }) {
  const open = useOpenThing()
  const labelId = React.useId()
  const [loaded, setLoaded] = React.useState<Loaded>({ status: "loading" })
  const [saving, setSaving] = React.useState<string | null>(null)
  const [saved, setSaved] = React.useState<string | null>(null)
  const [failed, setFailed] = React.useState(false)

  React.useEffect(() => {
    const controller = new AbortController()
    void loadEntityChoice(controller.signal).then((choice) => {
      if (controller.signal.aborted) return
      setLoaded(
        choice === null
          ? { status: "unavailable" }
          : { status: "ready", choice }
      )
    })
    return () => controller.abort()
  }, [])

  async function choose(entityId: string) {
    if (saving !== null) return
    setSaving(entityId)
    setFailed(false)
    const result = await saveDefaultEntity(entityId)
    setSaving(null)
    if (result.status === "saved") setSaved(result.value.entityId)
    else setFailed(true)
  }

  if (loaded.status === "loading")
    return (
      <p role="status" className="sr-only" data-slot="entity-question-status">
        Loading the choices…
      </p>
    )

  if (loaded.status === "unavailable")
    return (
      <p
        role="alert"
        data-slot="entity-question-status"
        className="text-sm text-destructive"
      >
        The choices could not be loaded.
      </p>
    )

  const { entities, defaultEntityId } = loaded.choice
  if (entities.length === 0)
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p role="status" data-slot="entity-question-status" className="text-sm">
          Add a business first.
        </p>
        <Button
          variant="outline"
          className="min-h-11"
          onClick={() => open("you")}
        >
          Add a business
        </Button>
      </div>
    )

  const current = saved ?? defaultEntityId
  const shown = saving ?? current
  const nameOf = (id: string | null) =>
    id === null
      ? "Choose"
      : (entities.find((entity) => entity.id === id)?.name ?? "Choose")
  return (
    <div data-slot="entity-question" className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span id={labelId} className="text-sm">
          These accounts count as
        </span>
        <Select
          value={shown}
          disabled={saving !== null}
          onValueChange={(value) => {
            if (typeof value === "string" && value !== shown) void choose(value)
          }}
        >
          <SelectTrigger
            aria-labelledby={labelId}
            aria-invalid={failed || undefined}
            className="min-h-11 w-44"
          >
            <SelectValue>{nameOf(shown)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {entities.map((entity) => (
              <SelectItem key={entity.id} value={entity.id}>
                {entity.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <p role="status" data-slot="entity-question-status" className="text-sm">
        {saving !== null
          ? "Saving…"
          : saved !== null
            ? `Saved. ${nameOf(saved)} applies when ${connector} syncs next.`
            : null}
      </p>
      {failed ? (
        <p
          role="alert"
          data-slot="entity-question-error"
          className="text-sm text-destructive"
        >
          {FIELD_MESSAGES.generic}
        </p>
      ) : null}
    </div>
  )
}
