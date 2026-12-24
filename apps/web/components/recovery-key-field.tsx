"use client"

import * as React from "react"
import { Eye, EyeOff } from "lucide-react"

import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@eido/ui/components/input-group"
import { Label } from "@eido/ui/components/label"
import { RECOVERY_KEY_ACCOUNT } from "@/lib/recovery"

/**
 * The recovery key as a login a password manager can save (`new-password`) or fill
 * (`current-password`): a hidden user name of its own beside a password field. The browser and
 * every manager know these two fields, so eido names no manager and never learns which one is used.
 */
function RecoveryKeyField({
  purpose,
  ...input
}: {
  purpose: "save" | "fill"
} & Pick<
  React.ComponentProps<"input">,
  "value" | "onChange" | "disabled" | "aria-invalid"
>) {
  const id = React.useId()
  const [shown, setShown] = React.useState(false)
  return (
    <div className="flex flex-col gap-2">
      <input
        type="text"
        name="username"
        autoComplete="username"
        value={RECOVERY_KEY_ACCOUNT}
        readOnly
        aria-hidden
        className="hidden"
      />
      <Label htmlFor={id}>
        {purpose === "save" ? "For your password manager" : "Recovery key"}
      </Label>
      <InputGroup className="h-12 rounded-xl">
        <InputGroupInput
          {...input}
          id={id}
          name="password"
          type={shown ? "text" : "password"}
          autoComplete={
            purpose === "save" ? "new-password" : "current-password"
          }
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          className="font-mono text-base"
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            aria-label={shown ? "Hide the key" : "Show the key"}
            aria-pressed={shown}
            size="icon-sm"
            onClick={() => setShown((now) => !now)}
          >
            {shown ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
  )
}

export { RecoveryKeyField }
