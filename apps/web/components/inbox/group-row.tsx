"use client"

import * as React from "react"
import { ChevronDown } from "lucide-react"
import { hasHidden } from "@eido/schemas"
import type {
  CoreApiCatchUp,
  CoreApiCatchUpGroup,
  CoreApiCatchUpUpdate,
  MailSortChange,
} from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { Switch } from "@eido/ui/components/switch"
import { cn } from "@eido/ui/lib/utils"
import { ChangeSentence, NameForm } from "@/components/inbox/change-sentence"
import { MessageRow, Senders } from "@/components/inbox/senders"
import { isKept, sendersMove } from "@/lib/inbox/catch-up"
import { DEFAULT_CHANGE } from "@/lib/inbox/change"
import { changeWords, count, hasEffect, quoted } from "@/lib/inbox/words"

const GROUP_NAME_MAX = 60

const plain = (name: string) => name.normalize("NFC").toLowerCase()

function groupNameProblem(
  name: string,
  others: readonly CoreApiCatchUpGroup[]
): string | undefined {
  const text = name.trim()
  if (text === "") return "Type a name"
  if (text.length > GROUP_NAME_MAX) return "Use a shorter name"
  if (hasHidden(text)) return "Use letters and numbers"
  return others.some((other) => plain(other.name) === plain(text))
    ? "Another group has this name"
    : undefined
}

/** One group: whether Clear covers it, how many, what happens. It opens in place to the rest. */
export function GroupRow({
  group,
  data,
  open,
  disabled,
  onOpen,
  onSave,
}: {
  group: CoreApiCatchUpGroup
  data: CoreApiCatchUp
  open: boolean
  disabled: boolean
  onOpen: (open: boolean) => void
  onSave: (update: CoreApiCatchUpUpdate) => Promise<boolean>
}) {
  const [renaming, setRenaming] = React.useState(false)
  const rename = React.useRef<HTMLButtonElement>(null)
  const { id, name, change } = group

  const toggle = (on: boolean) =>
    void onSave({
      group: {
        id,
        on,
        // Nothing happens to a group whose change does nothing, so switching it on gives it one.
        ...(on && !hasEffect(change) ? { change: DEFAULT_CHANGE } : {}),
      },
    })
  const edit = (next: MailSortChange) =>
    void onSave({
      group: {
        id,
        change: next,
        ...(group.on && !hasEffect(next) ? { on: false } : {}),
      },
    })
  // The form had the focus and is gone: its button takes it back.
  const wasRenaming = React.useRef(false)
  React.useEffect(() => {
    if (wasRenaming.current && !renaming) rename.current?.focus()
    wasRenaming.current = renaming
  }, [renaming])

  // Senders are moved to where bulk mail goes; a kept group is not a place to send them.
  const targets = data.groups.filter(
    (other) => other.id !== id && !isKept(other)
  )
  return (
    <li>
      <Collapsible open={open} onOpenChange={onOpen}>
        <div className="flex items-center gap-3">
          <Switch
            aria-label={`Clear ${quoted(name)}`}
            className="after:-inset-y-3"
            checked={group.on}
            disabled={disabled}
            onCheckedChange={toggle}
          />
          <CollapsibleTrigger className="group/row flex min-h-14 min-w-0 flex-1 items-center gap-3 rounded-lg py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/30">
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="font-medium break-words">{name}</span>
              <span className="text-sm break-words text-muted-foreground">
                {group.on ? changeWords(change) : "Stays"}
              </span>
            </span>
            <span
              className={cn(
                "shrink-0 font-medium tabular-nums",
                group.on ? null : "text-muted-foreground"
              )}
            >
              {count(group.count)}
            </span>
            <ChevronDown
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground transition-transform group-data-panel-open/row:rotate-180 motion-reduce:transition-none"
            />
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent>
          <div className="flex flex-col gap-4 pt-1 pb-5 @3xl:grid @3xl:grid-cols-2 @3xl:gap-8">
            <div className="flex min-w-0 flex-col gap-3">
              <ChangeSentence
                name={name}
                change={change}
                labels={data.labels}
                disabled={disabled}
                onChange={edit}
              />
              {renaming ? (
                <NameForm
                  label="Group name"
                  initial={name}
                  problem={(text) =>
                    groupNameProblem(
                      text,
                      data.groups.filter((other) => other.id !== id)
                    )
                  }
                  onCancel={() => setRenaming(false)}
                  onSave={(text) => {
                    setRenaming(false)
                    if (text !== name)
                      void onSave({ group: { id, name: text } })
                  }}
                />
              ) : (
                <Button
                  ref={rename}
                  variant="ghost"
                  className="min-h-11 self-start px-2"
                  disabled={disabled}
                  aria-label={`Rename ${quoted(name)}`}
                  onClick={() => setRenaming(true)}
                >
                  Rename
                </Button>
              )}
              {group.examples.length > 0 ? (
                <ul
                  aria-label={`Latest in ${quoted(name)}`}
                  className="divide-y"
                >
                  {group.examples.map((example) => (
                    <MessageRow
                      key={example.documentId}
                      message={example}
                      from
                    />
                  ))}
                </ul>
              ) : null}
            </div>
            <div className="flex min-w-0 flex-col">
              {group.guessed > 0 ? (
                <p className="text-sm text-muted-foreground">
                  {count(group.guessed)} {group.guessed === 1 ? "is" : "are"}{" "}
                  eido&apos;s guess
                </p>
              ) : null}
              <Senders
                group={group}
                targets={
                  isKept(group)
                    ? sendersMove(group)
                      ? targets
                      : []
                    : undefined
                }
                disabled={disabled}
                onMove={(address, to) => onSave({ sender: { address, to } })}
              />
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  )
}
