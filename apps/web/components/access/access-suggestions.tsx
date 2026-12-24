"use client"

import * as React from "react"

import { ACCESS_PARTIES, type GateAccessSuggestion } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Item, ItemActions, ItemContent } from "@eido/ui/components/item"
import { describeKind } from "@/lib/today"

/** "You approved the last 9 of these. Let these run without asking?" */
export function suggestionWords(suggestion: GateAccessSuggestion): string {
  const { suggests, answers, line } = suggestion
  if (suggests === "relax")
    return `You approved the last ${String(answers)} of these. Let these run without asking?`
  return `You turned down the last ${String(answers)} of these. ${line.act === 0 ? "Stop them?" : "Ask you every time?"}`
}

/** What eido suggests from the owner's own answers. Taking one only changes the draft. */
export function AccessSuggestions({
  suggestions,
  onApply,
  onDecline,
}: {
  suggestions: readonly GateAccessSuggestion[]
  onApply: (suggestion: GateAccessSuggestion) => void
  /** Resolves false when the gate did not take it. */
  onDecline: (id: string) => Promise<boolean>
}) {
  const [failed, setFailed] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState<string | null>(null)
  if (suggestions.length === 0) return null
  return (
    <ul
      aria-label="Suggestions"
      className="flex flex-col gap-2 px-4 pt-3.5 @2xl/access:px-6"
    >
      {suggestions.map((suggestion) => {
        const party = ACCESS_PARTIES.find(
          (one) => one.id === suggestion.line.party
        )
        return (
          <li key={suggestion.id}>
            <Item variant="outline" size="sm">
              <ItemContent>
                <span className="text-xs text-muted-foreground">
                  {`${party?.name ?? suggestion.line.party} · ${describeKind(suggestion.kind)}`}
                </span>
                <p className="text-sm">{suggestionWords(suggestion)}</p>
                {failed === suggestion.id ? (
                  <p role="alert" className="text-sm text-destructive">
                    That was not saved. Try again.
                  </p>
                ) : null}
              </ItemContent>
              <ItemActions>
                <Button
                  variant="outline"
                  className="min-h-11"
                  onClick={() => onApply(suggestion)}
                >
                  Change it
                </Button>
                <Button
                  variant="ghost"
                  className="min-h-11"
                  disabled={busy === suggestion.id}
                  onClick={() => {
                    setBusy(suggestion.id)
                    setFailed(null)
                    void onDecline(suggestion.id).then((done) => {
                      setBusy(null)
                      if (!done) setFailed(suggestion.id)
                    })
                  }}
                >
                  No thanks
                </Button>
              </ItemActions>
            </Item>
          </li>
        )
      })}
    </ul>
  )
}
