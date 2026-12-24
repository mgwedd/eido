"use client"

import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import { Switch } from "@eido/ui/components/switch"
import { Textarea } from "@eido/ui/components/textarea"
import {
  BUSINESS_LABELS,
  BUSINESS_RULES,
  LIST_LABELS,
  PER_DAY_MAX,
  type EmailRulesDraft,
} from "@/lib/email-rules"

const LISTS = [
  {
    list: "allow",
    hint: "One address or business domain per line. A domain does not cover its subdomains.",
  },
  {
    list: "ask",
    hint: "One address or domain per line. This wins over Always OK.",
  },
] as const

/** The owner's rules for which emails go without their passkey, signed with the rest of the page. */
export function EmailRulesEditor({
  id,
  rules,
  disabled,
  onChange,
}: {
  id: string
  rules: EmailRulesDraft
  disabled: boolean
  onChange: (rules: EmailRulesDraft) => void
}) {
  return (
    <FieldSet className="gap-3 rounded-lg border p-3">
      <FieldLegend variant="label" className="sr-only">
        Email rules
      </FieldLegend>
      <FieldDescription>
        Every person an email goes to has to pass these rules, and personal
        addresses (Gmail, iCloud, Outlook and the like) always wait for you
        unless you list them below.
      </FieldDescription>
      <FieldGroup className="gap-4">
        <Field>
          <FieldLabel htmlFor={`${id}-business`}>Business addresses</FieldLabel>
          <NativeSelect
            id={`${id}-business`}
            value={rules.business}
            disabled={disabled}
            aria-describedby={
              rules.business === "any" ? `${id}-business-warning` : undefined
            }
            className="w-full [&_select]:min-h-11"
            onChange={(event) => {
              const business = BUSINESS_RULES.find(
                (rule) => rule === event.target.value
              )
              if (business !== undefined) onChange({ ...rules, business })
            }}
          >
            {BUSINESS_RULES.map((rule) => (
              <NativeSelectOption key={rule} value={rule}>
                {BUSINESS_LABELS[rule]}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          {rules.business === "any" ? (
            <p
              id={`${id}-business-warning`}
              className="text-sm text-status-warn"
            >
              This lets an email go to anyone at a business you&apos;ve
              confirmed, so it&apos;s the least safe choice.
            </p>
          ) : null}
          <FieldDescription>
            A domain you haven&apos;t confirmed waits, unless you list it under
            Always OK. The first email there says whether Eido counts it as
            business or personal, and you can change that before you approve.
          </FieldDescription>
        </Field>
        <Field orientation="horizontal" className="min-h-11">
          <FieldLabel htmlFor={`${id}-sensitive`}>
            Ask when it looks to be about money, contracts, taxes, legal matters
            or health, or has a link
          </FieldLabel>
          <Switch
            id={`${id}-sensitive`}
            checked={rules.holdSensitive}
            disabled={disabled}
            onCheckedChange={(holdSensitive) =>
              onChange({ ...rules, holdSensitive })
            }
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-per-day`}>
            Most emails a day without asking
          </FieldLabel>
          <Input
            id={`${id}-per-day`}
            type="number"
            inputMode="numeric"
            min={0}
            max={PER_DAY_MAX}
            step={1}
            value={rules.perDay}
            disabled={disabled}
            className="min-h-11"
            onChange={(event) =>
              onChange({ ...rules, perDay: event.target.value })
            }
          />
        </Field>
        {LISTS.map(({ list, hint }) => (
          <Field key={list}>
            <FieldLabel htmlFor={`${id}-${list}`}>
              {LIST_LABELS[list]}
            </FieldLabel>
            <Textarea
              id={`${id}-${list}`}
              value={rules[list]}
              disabled={disabled}
              rows={3}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              aria-describedby={`${id}-${list}-hint`}
              onChange={(event) =>
                onChange({ ...rules, [list]: event.target.value })
              }
            />
            <FieldDescription id={`${id}-${list}-hint`}>
              {hint}
            </FieldDescription>
          </Field>
        ))}
      </FieldGroup>
    </FieldSet>
  )
}
