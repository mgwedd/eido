"use client"

import * as React from "react"

import type { GateRoutineStep } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { OpenButton } from "@/components/list-parts"
import {
  AddressesField,
  NumberField,
  Pills,
} from "@/components/routines/picker-parts"
import { WordsFields } from "@/components/routines/words-fields"
import { emptyStep, NO_ACCOUNT, type Step } from "@/lib/routines/edit"
import type { MailAccount } from "@/lib/routines/api"

const KINDS = [
  { value: "email", label: "Email someone" },
  { value: "todo", label: "Add a to-do" },
  { value: "ask", label: "Look something up" },
  { value: "write", label: "Write something new" },
  { value: "brief", label: "Morning brief" },
] as const satisfies readonly { value: GateRoutineStep["do"]; label: string }[]

const ADDRESS = "name@example.com"

/** Which account it goes from. With one there is nothing to choose. */
function AccountField({
  account,
  accounts,
  onChange,
}: {
  account: string
  accounts: readonly MailAccount[] | null | undefined
  onChange: (account: string) => void
}) {
  if (accounts === undefined) return null
  const known = accounts?.some(({ connector }) => connector === account)
  if (accounts === null || accounts.length === 0)
    return (
      <div className="flex flex-wrap items-center gap-x-2 text-sm">
        <p>
          {accounts === null
            ? "Your email accounts could not be read."
            : "No account can send email now."}
        </p>
        <OpenButton kind="connections" full={false}>
          Open connections
        </OpenButton>
      </div>
    )
  if (accounts.length === 1 && known === true) return null
  return (
    <>
      {known === true || account === NO_ACCOUNT ? null : (
        <p className="text-sm text-destructive">
          The account it went from cannot send now.
        </p>
      )}
      <Pills
        label="From"
        value={account}
        options={accounts.map(({ connector, label }) => ({
          value: connector,
          label,
        }))}
        onChange={onChange}
      />
    </>
  )
}

function EmailFields({
  step,
  accounts,
  hasDue,
  onChange,
}: {
  step: Step<"email">
  accounts: readonly MailAccount[] | null | undefined
  hasDue: boolean
  onChange: (step: GateRoutineStep) => void
}) {
  const [copies, setCopies] = React.useState(step.cc !== undefined)
  return (
    <>
      <AccountField
        account={step.account}
        accounts={accounts}
        onChange={(account) => onChange({ ...step, account })}
      />
      <AddressesField
        label="To"
        placeholder={ADDRESS}
        value={step.to}
        onChange={(to) => onChange({ ...step, to })}
      />
      {copies ? (
        <AddressesField
          label="Copy to"
          placeholder={ADDRESS}
          value={step.cc ?? []}
          onChange={(list) => {
            const next: Step<"email"> = { ...step, cc: list }
            if (list.length === 0) delete next.cc
            onChange(next)
          }}
        />
      ) : (
        <Button
          variant="ghost"
          className="-mx-3 min-h-11 self-start text-muted-foreground"
          onClick={() => setCopies(true)}
        >
          Copy someone in
        </Button>
      )}
      <WordsFields
        hasDue={hasDue}
        fields={[
          {
            label: "Subject",
            value: step.subject,
            maxLength: 200,
            onChange: (subject) => onChange({ ...step, subject }),
          },
          {
            label: "Text",
            value: step.body,
            maxLength: 10_000,
            long: true,
            onChange: (body) => onChange({ ...step, body }),
          },
        ]}
      />
    </>
  )
}

function TodoFields({
  step,
  hasDue,
  onChange,
}: {
  step: Step<"todo">
  hasDue: boolean
  onChange: (step: GateRoutineStep) => void
}) {
  return (
    <>
      <WordsFields
        hasDue={hasDue}
        fields={[
          {
            label: "To-do",
            value: step.title,
            maxLength: 200,
            onChange: (title) => onChange({ ...step, title }),
          },
          {
            label: "Notes",
            value: step.notes ?? "",
            maxLength: 2_000,
            long: true,
            onChange: (text) => {
              const next: Step<"todo"> = { ...step, notes: text }
              if (text === "") delete next.notes
              onChange(next)
            },
          },
        ]}
      />
      <NumberField
        label="Due after how many days"
        tip={{
          label: "When the to-do is due",
          text: "Counted from the day it runs, so 0 is the same day. Leave it empty for no date.",
        }}
        value={step.dueInDays}
        min={0}
        max={365}
        onChange={(dueInDays) => onChange({ ...step, dueInDays })}
        onClear={() => {
          const next = { ...step }
          delete next.dueInDays
          onChange(next)
        }}
      />
    </>
  )
}

function StepFields(props: {
  step: GateRoutineStep
  accounts: readonly MailAccount[] | null | undefined
  hasDue: boolean
  onChange: (step: GateRoutineStep) => void
}) {
  const { step, hasDue, onChange } = props
  switch (step.do) {
    case "brief":
      return null
    case "email":
      return <EmailFields {...props} step={step} />
    case "todo":
      return <TodoFields {...props} step={step} />
    case "ask":
      return (
        <WordsFields
          hasDue={hasDue}
          fields={[
            {
              label: "Question",
              value: step.question,
              maxLength: 500,
              long: true,
              onChange: (question) => onChange({ ...step, question }),
            },
          ]}
        />
      )
    case "write":
      return (
        <WordsFields
          hasDue={hasDue}
          fields={[
            {
              label: "What to write",
              value: step.request,
              maxLength: 1_000,
              long: true,
              onChange: (request) => onChange({ ...step, request }),
            },
          ]}
        />
      )
  }
}

/** One thing a routine does. A kind picked again has what it had before. */
export function StepPicker({
  step,
  accounts,
  hasDue,
  onChange,
}: {
  step: GateRoutineStep
  accounts: readonly MailAccount[] | null | undefined
  hasDue: boolean
  onChange: (step: GateRoutineStep) => void
}) {
  const [kept, setKept] = React.useState<
    Partial<Record<GateRoutineStep["do"], GateRoutineStep>>
  >({})
  return (
    <>
      <Pills
        label="Does"
        tip={{
          label: "What each kind of step does",
          text: "An email and a to-do say what you wrote. Looking up and writing use the model on your Mac, and what it writes always waits for you.",
        }}
        value={step.do}
        options={KINDS}
        onChange={(to) => {
          setKept({ ...kept, [step.do]: step })
          onChange(kept[to] ?? emptyStep(to))
        }}
      />
      <StepFields
        key={step.do}
        step={step}
        accounts={accounts}
        hasDue={hasDue}
        onChange={onChange}
      />
    </>
  )
}
