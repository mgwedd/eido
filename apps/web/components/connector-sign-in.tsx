"use client"

import * as React from "react"
import { Copy, ExternalLink } from "lucide-react"

import { Button } from "@eido/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@eido/ui/components/dialog"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@eido/ui/components/sheet"
import { useIsMobile } from "@eido/ui/hooks/use-mobile"
import { AdminSecretField } from "@/components/admin-secret-field"
import { TierChip } from "@/components/admin-step-up"
import {
  googleName,
  resultReason,
  removeCopy,
  type ConnectResult,
  type GooglePrepare,
  type GoogleTarget,
  type NoCredentialConnector,
  type SecretResult,
} from "@/lib/admin/connectors"
import { failureWhy } from "@/lib/connector-problem"
import { displayName } from "@/lib/connectors"

/** A line announced after an action or a return from Google. */
export type Notice = { role: "status" | "alert"; text: string }

/** What Connections can do; the view wires each to the gate through the passkey prompts. */
export type ConnectorActions = {
  sealBridge: (pin: string, read: () => string) => Promise<SecretResult>
  changePin: (pin: string) => Promise<SecretResult>
  sealSimpleFin: (read: () => string) => Promise<SecretResult>
  prepareGoogle: (target: GoogleTarget) => Promise<GooglePrepare>
  startGoogle: (
    target: GoogleTarget,
    prepared: Extract<GooglePrepare, { kind: "ready" }>["prepared"],
    read: (() => string) | undefined
  ) => Promise<SecretResult>
  connect: (id: NoCredentialConnector) => Promise<ConnectResult>
  remove: (id: string) => void
  /** Reads the connectors again after a re-pin. */
  repinned: () => void
}

/** "gmail.modify" for a scope address, the part after its last slash. */
export function scopeName(scope: string): string {
  return scope.slice(scope.lastIndexOf("/") + 1)
}

/** The line an action came to: nothing while there is none. */
export function NoticeLine({ notice }: { notice: Notice | null }) {
  if (notice === null) return null
  return (
    <p
      role={notice.role}
      className={
        notice.role === "alert"
          ? "text-sm text-destructive"
          : "text-sm text-muted-foreground"
      }
    >
      {notice.text}
    </p>
  )
}

/**
 * The secret field of a connector, open only while the owner enters one, so an empty input never
 * reads as "not connected".
 */
export function CredentialField({
  setUp,
  onClose,
  ...field
}: Omit<React.ComponentProps<typeof AdminSecretField>, "onSealed"> & {
  /** Something is stored already, and this replaces it. */
  setUp: boolean
  /** Closes the field: with the line to show once sealed, without one on Cancel. */
  onClose: (sealed?: string) => void
}) {
  return (
    <div className="flex flex-col gap-3">
      {setUp ? (
        <p className="text-sm text-muted-foreground">
          This replaces the stored credential.
        </p>
      ) : null}
      <AdminSecretField {...field} onSealed={onClose} />
      <Button
        type="button"
        variant="ghost"
        className="min-h-11 self-start"
        onClick={() => onClose()}
      >
        Cancel
      </Button>
    </div>
  )
}

type Ready = Extract<GooglePrepare, { kind: "ready" }>

/** One Google sign-in: signed, and asking for the client secret first only when the vault has none. */
export function useGoogleSignIn(
  target: GoogleTarget,
  actions: ConnectorActions
) {
  const [busy, setBusy] = React.useState(false)
  const [secretFor, setSecretFor] = React.useState<Ready | null>(null)
  const [notice, setNotice] = React.useState<Notice | null>(null)

  async function begin() {
    setBusy(true)
    setNotice(null)
    const prepared = await actions.prepareGoogle(target)
    if (prepared.kind === "failed") {
      setNotice({
        role: "alert",
        text: `Could not start ${googleName(target)}: ${prepared.reason}.`,
      })
    } else if (!prepared.clientSecretStored) {
      setSecretFor(prepared)
    } else {
      const result = await actions.startGoogle(
        target,
        prepared.prepared,
        undefined
      )
      if (result.kind === "sealed")
        setNotice({ role: "status", text: "Opening Google…" })
      else if (result.kind !== "cancelled")
        setNotice({
          role: "alert",
          text: `Could not connect ${googleName(target)}: ${resultReason(result)}.`,
        })
    }
    setBusy(false)
  }

  return {
    target,
    actions,
    busy,
    notice,
    secretFor,
    begin: () => void begin(),
    cancel: () => setSecretFor(null),
  }
}

type GoogleSignIn = ReturnType<typeof useGoogleSignIn>

export function GoogleButton({
  signIn,
  label,
  variant,
}: {
  signIn: GoogleSignIn
  label: string
  variant: "default" | "outline"
}) {
  if (signIn.secretFor !== null) return null
  return (
    <Button
      type="button"
      variant={variant}
      disabled={signIn.busy}
      className="min-h-11"
      onClick={signIn.begin}
    >
      {label}
    </Button>
  )
}

/** What a Google sign-in asks for or says, under its button. */
export function GoogleSteps({ signIn }: { signIn: GoogleSignIn }) {
  const { actions, target, secretFor } = signIn
  return (
    <>
      {secretFor === null ? null : (
        <div className="flex flex-col gap-3">
          <AdminSecretField
            label="Google client secret"
            submitLabel="Seal and connect"
            busyLabel="Sealing…"
            onSeal={(read) =>
              actions.startGoogle(target, secretFor.prepared, read)
            }
          />
          <Button
            type="button"
            variant="ghost"
            className="min-h-11 self-start"
            onClick={signIn.cancel}
          >
            Cancel
          </Button>
        </div>
      )}
      <NoticeLine notice={signIn.notice} />
    </>
  )
}

function CopyUriButton({ uri }: { uri: string }) {
  const [copied, setCopied] = React.useState(false)

  const onCopy = async () => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(uri)
        setCopied(true)
        setTimeout(() => setCopied(false), 2000)
      }
    } catch {
      // ignore clipboard error
    }
  }

  return (
    <Button
      type="button"
      variant="outline"
      className="ml-auto min-h-11"
      onClick={() => void onCopy()}
    >
      <Copy aria-hidden />
      {copied ? "Copied" : "Copy"}
    </Button>
  )
}

/** What to set up at Google before the first sign-in, while the gate has no client ID. */
export function GoogleChecklist({
  target,
  redirectUri,
}: {
  target: GoogleTarget
  /** The address Google must send the owner back to; absent when the gate has none yet. */
  redirectUri: string | undefined
}) {
  const apiLibraryUrl =
    target === "gmail"
      ? "https://console.cloud.google.com/apis/library/gmail.googleapis.com"
      : "https://console.cloud.google.com/apis/library/drive.googleapis.com"
  const apiName = target === "gmail" ? "Gmail API" : "Google Drive API"

  return (
    <div
      data-region={`google-checklist-${target}`}
      className="flex flex-col gap-3 text-sm text-muted-foreground"
    >
      <p className="font-medium text-foreground">
        Set up Google Cloud credentials to connect:
      </p>
      <ol className="flex list-decimal flex-col gap-2 pl-5">
        <li>
          <a
            href={apiLibraryUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 items-center gap-1 font-medium text-foreground underline underline-offset-4"
          >
            Enable {apiName}
            <ExternalLink aria-hidden className="size-3.5" />
          </a>
        </li>
        <li>
          <a
            href="https://console.cloud.google.com/apis/credentials/consent"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 items-center gap-1 font-medium text-foreground underline underline-offset-4"
          >
            Configure OAuth consent screen
            <ExternalLink aria-hidden className="size-3.5" />
          </a>
        </li>
        <li className="flex flex-col items-start gap-1.5">
          <a
            href="https://console.cloud.google.com/apis/credentials"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 items-center gap-1 font-medium text-foreground underline underline-offset-4"
          >
            Create OAuth client ID (Web application)
            <ExternalLink aria-hidden className="size-3.5" />
          </a>
          {redirectUri === undefined ? null : (
            <div className="flex w-full flex-wrap items-center gap-2 rounded-md border border-border bg-muted/50 p-2 text-xs">
              <span className="font-medium text-muted-foreground">
                Authorized redirect URI:
              </span>
              <span
                role="status"
                data-region={`google-checklist-uri-${target}`}
                className="font-mono break-all text-foreground select-all"
              >
                {redirectUri}
              </span>
              <CopyUriButton uri={redirectUri} />
            </div>
          )}
        </li>
        <li>
          <span>
            Set{" "}
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
              EIDO_GOOGLE_CLIENT_ID
            </code>{" "}
            in{" "}
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
              stack.env
            </code>{" "}
            and restart the stack.
          </span>
        </li>
      </ol>
    </div>
  )
}

/** What a Connect attempt announces under its button. */
function connectNotice(
  id: NoCredentialConnector,
  result: Exclude<ConnectResult, { kind: "cancelled" }>
): Notice {
  const name = displayName(id)
  if (result.kind !== "connected")
    return {
      role: "alert",
      text: `Could not connect ${name}: ${resultReason(result)}.`,
    }
  const { health, lastError } = result.health
  if (health === "healthy")
    return { role: "status", text: `${name} connected.` }
  return {
    role: "alert",
    text: `${name} did not pass its check. ${failureWhy(id, lastError)}`,
  }
}

/** One signed Connect of a service that takes no credential: Things, or the Mac's Calendar and Reminders. */
export function useConnect(
  id: NoCredentialConnector,
  actions: ConnectorActions
) {
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<Notice | null>(null)

  async function connect() {
    setBusy(true)
    setNotice(null)
    const result = await actions.connect(id)
    if (result.kind !== "cancelled") setNotice(connectNotice(id, result))
    setBusy(false)
  }

  return { busy, notice, connect: () => void connect() }
}

/** The remove confirmation: a Dialog on desktop, a bottom Sheet on phones. Escape cancels. */
export function RemoveConfirm({
  id,
  onConfirm,
  onCancel,
}: {
  id: string | null
  onConfirm: (id: string) => void
  onCancel: () => void
}) {
  const mobile = useIsMobile()
  const copy = removeCopy(id ?? "")
  const onOpenChange = (open: boolean) => {
    if (!open) onCancel()
  }
  const body = (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <span className="font-heading text-base font-medium">{copy.title}</span>
        <TierChip tier="elevated" />
      </div>
      <p className="text-sm text-muted-foreground">{copy.text}</p>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="destructive"
          onClick={() => id !== null && onConfirm(id)}
        >
          {copy.button}
        </Button>
      </div>
    </div>
  )
  if (mobile)
    return (
      <Sheet open={id !== null} onOpenChange={onOpenChange}>
        <SheetContent side="bottom" showCloseButton={false} className="p-4">
          <SheetHeader className="sr-only">
            <SheetTitle>{copy.title}</SheetTitle>
            <SheetDescription>{copy.text}</SheetDescription>
          </SheetHeader>
          {body}
          <SheetFooter className="hidden" />
        </SheetContent>
      </Sheet>
    )
  return (
    <Dialog open={id !== null} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false}>
        <DialogHeader className="sr-only">
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.text}</DialogDescription>
        </DialogHeader>
        {body}
        <DialogFooter className="hidden" />
      </DialogContent>
    </Dialog>
  )
}
