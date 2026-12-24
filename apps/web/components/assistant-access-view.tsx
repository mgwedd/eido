"use client"

import { ArrowLeft } from "lucide-react"
import Link from "next/link"
import * as React from "react"

import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import { Switch } from "@eido/ui/components/switch"
import { EmailRulesEditor } from "@/components/email-rules-editor"
import {
  ACCESS_GROUPS,
  ACCESS_MESSAGES,
  APPROVAL_LABELS,
  EMPTY_DRAFT,
  approvalModes,
  choiceOf,
  draftChanged,
  draftFromView,
  followsEmailRules,
  loadAssistantAccess,
  signAssistantAccess,
  tableFromDraft,
  withApproval,
  withToggle,
  type AccessApproval,
  type AccessChoice,
  type AccessDraft,
  type AccessLoad,
  type AccessTool,
} from "@/lib/assistant-access"
import { outcomeMessage, type SettingsProposalState } from "@/lib/ask-settings"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import type { EmailRulesDraft } from "@/lib/email-rules"

type ScreenLoad = AccessLoad | { status: "loading" }

const isApproval = (value: string): value is AccessApproval =>
  Object.hasOwn(APPROVAL_LABELS, value)

function ToolRow({
  tool,
  choice,
  emailRules,
  disabled,
  onToggle,
  onApproval,
  onEmailRules,
}: {
  tool: AccessTool
  choice: AccessChoice
  emailRules?: EmailRulesDraft
  disabled: boolean
  onToggle: (name: string, enabled: boolean) => void
  onApproval: (name: string, approval: AccessApproval) => void
  onEmailRules: (rules: EmailRulesDraft) => void
}) {
  const titleId = `access-${tool.name}`
  return (
    <li className="flex flex-col gap-2 py-3">
      <div className="flex min-h-11 items-start justify-between gap-3">
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="flex items-center gap-2">
            <span id={titleId} className="text-sm font-medium">
              {tool.title}
            </span>
            {tool.sensitivity === "sensitive" ? (
              <Badge variant="destructive">Sensitive</Badge>
            ) : null}
          </span>
          <span className="text-xs text-muted-foreground">
            {tool.description}
          </span>
          {tool.connectorOff === true ? (
            <span className="text-xs text-muted-foreground">
              Its connector is off, so Claude does not see this tool yet.
            </span>
          ) : null}
        </span>
        <Switch
          aria-labelledby={titleId}
          checked={choice.enabled}
          disabled={disabled}
          onCheckedChange={(checked) => onToggle(tool.name, checked)}
        />
      </div>
      {!tool.readOnly && choice.enabled ? (
        <NativeSelect
          aria-label={`How ${tool.title} is approved`}
          value={choice.approval}
          disabled={disabled}
          className="w-full [&_select]:min-h-11"
          onChange={(event) => {
            const value = event.target.value
            if (isApproval(value)) onApproval(tool.name, value)
          }}
        >
          {approvalModes(tool).map((mode) => (
            <NativeSelectOption key={mode} value={mode}>
              {APPROVAL_LABELS[mode]}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      ) : null}
      {emailRules !== undefined && followsEmailRules(choice) ? (
        <EmailRulesEditor
          id={`${titleId}-rules`}
          rules={emailRules}
          disabled={disabled}
          onChange={onEmailRules}
        />
      ) : null}
    </li>
  )
}

/** The page body for a given load, draft and signing state; no fetching here. */
function AssistantAccessScreen({
  load,
  draft,
  signing,
  onToggle,
  onApproval,
  onEmailRules,
  onSave,
  onRetry,
}: {
  load: ScreenLoad
  draft: AccessDraft
  signing?: SettingsProposalState
  onToggle: (name: string, enabled: boolean) => void
  onApproval: (name: string, approval: AccessApproval) => void
  onEmailRules: (rules: EmailRulesDraft) => void
  onSave: () => void
  onRetry: () => void
}) {
  if (load.status === "loading" || load.status === "expired")
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {ACCESS_MESSAGES.loading}
      </p>
    )
  if (load.status !== "ready")
    return (
      <div className="flex flex-col gap-3">
        <p role="alert" className="text-sm text-destructive">
          {load.status === "unreachable"
            ? ACCESS_MESSAGES.unreachable
            : ACCESS_MESSAGES.error}
        </p>
        <Button
          variant="outline"
          onClick={onRetry}
          className="min-h-11 self-start"
        >
          Retry
        </Button>
      </div>
    )
  const { view } = load
  const busy = signing?.status === "signing"
  const outcome =
    signing === undefined || signing.status === "signing"
      ? undefined
      : outcomeMessage(signing)
  const changed = draftChanged(view, draft)
  return (
    <>
      <p className="text-sm text-muted-foreground">
        Choose what Claude can see and propose through eido. Mail, messages and
        money stay off unless you turn them on. Every change here is signed with
        your passkey.
      </p>
      {view.verified ? null : (
        <p role="alert" className="text-sm text-destructive">
          {ACCESS_MESSAGES.unverified}
        </p>
      )}
      {ACCESS_GROUPS.map(({ group, title }) => {
        const tools = view.tools.filter((tool) => tool.group === group)
        if (tools.length === 0) return null
        const headingId = `access-group-${group}`
        return (
          <Card key={group} role="group" aria-labelledby={headingId}>
            <CardHeader>
              <h2 id={headingId} className="text-base font-semibold">
                {title}
              </h2>
            </CardHeader>
            <CardContent>
              <ul className="flex flex-col divide-y divide-border">
                {tools.map((tool) => (
                  <ToolRow
                    key={tool.name}
                    tool={tool}
                    choice={choiceOf(tool, draft)}
                    emailRules={draft.emailRules}
                    disabled={busy}
                    onToggle={onToggle}
                    onApproval={onApproval}
                    onEmailRules={onEmailRules}
                  />
                ))}
              </ul>
            </CardContent>
          </Card>
        )
      })}
      <div className="flex flex-col gap-2">
        <Button
          onClick={onSave}
          disabled={busy || !changed}
          className="min-h-11 self-start"
        >
          Sign and save
        </Button>
        {busy ? (
          <p role="status" className="text-sm text-muted-foreground">
            {ACCESS_MESSAGES.signing}
          </p>
        ) : outcome === undefined ? null : (
          <p
            role={outcome.role}
            className={
              outcome.role === "alert"
                ? "text-sm text-destructive"
                : "text-sm text-muted-foreground"
            }
          >
            {outcome.text}
          </p>
        )}
      </div>
    </>
  )
}

/** Loads the view, keeps the owner's switches and email rules, and signs the whole table on Save. */
function useAssistantAccess() {
  const [load, setLoad] = React.useState<ScreenLoad>({ status: "loading" })
  const [draft, setDraft] = React.useState<AccessDraft>(EMPTY_DRAFT)
  const [signing, setSigning] = React.useState<SettingsProposalState>()
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    const controller = new AbortController()
    void loadAssistantAccess(controller.signal)
      .then((next) => {
        if (next.status === "expired") {
          window.location.replace(expiredUnlockUrl(window.location.pathname))
          return
        }
        if (next.status === "ready") setDraft(draftFromView(next.view))
        setLoad(next)
      })
      .catch(() => {
        // Aborted on unmount; nothing to show.
      })
    return () => controller.abort()
  }, [attempt])

  const onToggle = (name: string, enabled: boolean) => {
    if (load.status !== "ready") return
    const { view } = load
    setSigning(undefined)
    setDraft((current) => withToggle(view, current, name, enabled))
  }
  const onApproval = (name: string, approval: AccessApproval) => {
    setSigning(undefined)
    setDraft((current) => withApproval(current, name, approval))
  }
  const onEmailRules = (emailRules: EmailRulesDraft) => {
    setSigning(undefined)
    setDraft((current) => ({ ...current, emailRules }))
  }
  const onSave = () => {
    if (load.status !== "ready") return
    const table = tableFromDraft(load.view, draft)
    setSigning({ status: "signing" })
    void signAssistantAccess(table).then((outcome) => {
      setSigning(outcome)
      if (outcome.status === "saved") setAttempt((n) => n + 1)
    })
  }
  return {
    load,
    draft,
    signing,
    onToggle,
    onApproval,
    onEmailRules,
    onSave,
    onRetry: () => {
      setLoad({ status: "loading" })
      setAttempt((n) => n + 1)
    },
  }
}

function AssistantAccessView() {
  const state = useAssistantAccess()
  return (
    <>
      <header className="flex flex-col gap-1">
        <Link
          href="/settings"
          className="inline-flex min-h-11 items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft aria-hidden className="size-4" />
          Settings
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Claude access</h1>
      </header>
      <div className="flex max-w-2xl flex-col gap-4">
        <AssistantAccessScreen {...state} />
      </div>
    </>
  )
}

export { AssistantAccessScreen, AssistantAccessView }
