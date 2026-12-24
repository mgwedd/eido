"use client"

import Link from "next/link"
import * as React from "react"
import {
  CircleCheck,
  Copy,
  ExternalLink,
  Lock,
  PenLine,
  TriangleAlert,
} from "lucide-react"

import { Badge } from "@eido/ui/components/badge"
import { Button, buttonVariants } from "@eido/ui/components/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@eido/ui/components/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@eido/ui/components/dialog"
import { Field, FieldDescription, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@eido/ui/components/sheet"
import { AdminConnectorsSkeleton } from "@/components/skeletons"
import { useIsMobile } from "@eido/ui/hooks/use-mobile"
import { AdminSecretField } from "@/components/admin-secret-field"
import { AdminError, AdminUnreachable } from "@/components/admin-shell"
import { useRetryOnReturn } from "@/hooks/use-refresh-on-return"
import { DriftReview, UpdateReview } from "@/components/connector-drift-review"
import { TierChip, useAdmin } from "@/components/admin-step-up"
import {
  APPLE,
  changeBridgePin,
  connectNoCredential,
  googleName,
  landingMessage,
  PROTON,
  prepareGoogle,
  readGoogleLanding,
  resultReason,
  removeConnector,
  removeCopy,
  removeFailure,
  sealBridgePassword,
  sealSimpleFin,
  SIMPLEFIN,
  startGoogle,
  THINGS,
  type ConnectResult,
  type GooglePrepare,
  type GoogleTarget,
  type NoCredentialConnector,
  type SecretResult,
} from "@/lib/admin/connectors"
import { connectorProblem, failureWhy } from "@/lib/connector-problem"
import {
  connectionStatus,
  connectorAnchor,
  awaitsUpdate,
  disabledByDrift,
  displayName,
  isSetUp,
  loadConnectors,
  statusTime,
  type Connector,
} from "@/lib/connectors"
import type { GateConnectorSettings } from "@eido/schemas"
import { loadFileRoots } from "@/lib/settings"

export type AdminConnectorsState =
  | { status: "loading" }
  | { status: "unreachable" }
  | { status: "error" }
  | {
      status: "ready"
      connectors: readonly Connector[]
      /** The allowed-folder count, or null when it could not be read. */
      folders: number | null
      /** The gate's time of the answer. */
      asOf?: string
      googleRedirectUri?: string
      googleTargets?: GateConnectorSettings["googleTargets"]
      messagesReader?: GateConnectorSettings["messagesReader"]
    }

/** A line the page announces after an action or a return from Google. */
export type Notice = { role: "status" | "alert"; text: string }

/** What the cards can do; the View wires each to the gate through the Admin prompts. */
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

/** When the gate's answer was made, for the cards' problem lines. */
const StatusTime = React.createContext(statusTime(undefined))

/** "gmail.modify" for a scope address, the part after its last slash. */
export function scopeName(scope: string): string {
  return scope.slice(scope.lastIndexOf("/") + 1)
}

const TONES = {
  ok: "border-status-ok/40 text-status-ok",
  warn: "border-status-warn/40 text-status-warn",
  off: "text-muted-foreground",
} as const

/** The header chip: a check and green when it works, a warning when it needs the owner. */
function StatusChip({
  tone,
  label,
}: {
  tone: keyof typeof TONES
  label: string
}) {
  return (
    <Badge variant="outline" className={TONES[tone]}>
      {tone === "ok" ? <CircleCheck aria-hidden /> : null}
      {tone === "warn" ? <TriangleAlert aria-hidden /> : null}
      {label}
    </Badge>
  )
}

function StatusBadge({ connector }: { connector: Connector | undefined }) {
  return <StatusChip {...connectionStatus(connector)} />
}

/**
 * The secret field of a connector. Once a credential is stored the field stays away until the
 * owner asks to replace it, so an empty input never reads as "not connected".
 */
function CredentialField({
  setUp,
  replaceLabel,
  ...field
}: Omit<React.ComponentProps<typeof AdminSecretField>, "onSealed"> & {
  setUp: boolean
  replaceLabel: string
}) {
  const [replacing, setReplacing] = React.useState(false)
  const [sealed, setSealed] = React.useState("")
  return (
    <div className="flex flex-col gap-3">
      <p role="status" className="text-sm text-muted-foreground empty:hidden">
        {sealed}
      </p>
      {setUp && !replacing ? (
        <Button
          type="button"
          variant="outline"
          className="min-h-11 self-start"
          onClick={() => {
            setSealed("")
            setReplacing(true)
          }}
        >
          {replaceLabel}
        </Button>
      ) : (
        <>
          {setUp ? (
            <p className="text-sm text-status-warn">
              This replaces the stored credential.
            </p>
          ) : null}
          <AdminSecretField
            {...field}
            onSealed={(message) => {
              setSealed(message)
              setReplacing(false)
            }}
          />
          {setUp ? (
            <Button
              type="button"
              variant="ghost"
              className="min-h-11 self-start"
              onClick={() => setReplacing(false)}
            >
              Cancel
            </Button>
          ) : null}
        </>
      )}
    </div>
  )
}

function ConnectorCard({
  id,
  title,
  description,
  badges,
  children,
}: {
  /** The connector's gate name; the card's anchor id, which the Connectors page links to. */
  id: string
  title: string
  description?: string
  badges: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <Card id={connectorAnchor(id)} role="group" aria-label={title}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <h2 className="font-heading text-base font-medium">{title}</h2>
          {badges}
        </CardTitle>
        {description === undefined ? null : (
          <CardDescription className="break-words">
            {description}
          </CardDescription>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">{children}</CardContent>
    </Card>
  )
}

/** Why the card's connector is not working and what fixes it; the first one of several that has something. */
function ProblemLine({
  connectors,
  link = false,
}: {
  connectors: readonly (Connector | undefined)[]
  /** Set where the card itself has no control for the step. */
  link?: boolean
}) {
  const now = React.useContext(StatusTime)
  const problem = connectors
    .map((connector) =>
      connector === undefined ? null : connectorProblem(connector, now)
    )
    .find((found) => found !== null)
  if (problem === undefined) return null
  return (
    <p className="text-sm text-status-warn" data-slot="connector-problem">
      {problem.why} {problem.step}
      {link && problem.href?.startsWith("/connectors") ? (
        <>
          {" "}
          <Link href={problem.href} className="underline">
            {problem.linkLabel}
          </Link>
        </>
      ) : null}
    </p>
  )
}

/** The re-pin a card's connector waits for, one at a time where a card covers several. */
function Drift({
  connectors,
  onRepinned,
}: {
  connectors: readonly (Connector | undefined)[]
  onRepinned: () => void
}) {
  const drifted = connectors.find((c) => c !== undefined && disabledByDrift(c))
  const updatable = connectors.find((c) => c !== undefined && awaitsUpdate(c))
  return drifted !== undefined && disabledByDrift(drifted) ? (
    <DriftReview
      key={drifted.name}
      connector={drifted}
      onRepinned={onRepinned}
    />
  ) : updatable !== undefined && awaitsUpdate(updatable) ? (
    <UpdateReview
      key={updatable.name}
      connector={updatable}
      onRepinned={onRepinned}
    />
  ) : null
}

function RemoveButton({
  id,
  onRemove,
}: {
  id: string
  onRemove: (id: string) => void
}) {
  return (
    <Button
      type="button"
      variant="outline"
      className="min-h-11"
      onClick={() => onRemove(id)}
    >
      <Lock aria-hidden />
      Remove
    </Button>
  )
}

/** Sign in with Google: signed; asks for the client secret first only when the vault has none. */
function GoogleAction({
  target,
  label,
  actions,
}: {
  target: GoogleTarget
  label: string
  actions: ConnectorActions
}) {
  const [busy, setBusy] = React.useState(false)
  const [secretFor, setSecretFor] = React.useState<Extract<
    GooglePrepare,
    { kind: "ready" }
  > | null>(null)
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

  return (
    <div className="flex flex-col gap-3">
      {secretFor === null ? (
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          className="min-h-11 self-start"
          onClick={() => void begin()}
        >
          <PenLine aria-hidden />
          {label}
        </Button>
      ) : (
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
            onClick={() => setSecretFor(null)}
          >
            Cancel
          </Button>
        </div>
      )}
      {notice === null ? null : (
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
      )}
    </div>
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
      size="sm"
      className="ml-auto h-7 min-h-7 gap-1 px-2 text-xs"
      onClick={() => void onCopy()}
    >
      <Copy aria-hidden className="size-3" />
      {copied ? "Copied" : "Copy"}
    </Button>
  )
}

function GoogleChecklist({
  target,
  redirectUri,
}: {
  target: GoogleTarget
  redirectUri: string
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
            className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-4 hover:text-primary/80"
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
            className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-4 hover:text-primary/80"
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
            className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-4 hover:text-primary/80"
          >
            Create OAuth client ID (Web application)
            <ExternalLink aria-hidden className="size-3.5" />
          </a>
          <div className="mt-1 flex w-full flex-wrap items-center gap-2 rounded-md border border-border bg-muted/50 p-2 text-xs">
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

function GoogleCard({
  target,
  id,
  connector,
  actions,
  onRemove,
  redirectUri,
  clientIdConfigured = true,
  stored = isSetUp(connector),
  readClientConfigured = false,
  readStored = isSetUp(connector),
}: {
  target: GoogleTarget
  id: string
  connector: Connector | undefined
  actions: ConnectorActions
  onRemove: (id: string) => void
  redirectUri?: string
  clientIdConfigured?: boolean
  /** Whether the vault holds this target's own Google grant; the connector's state when unsaid. */
  stored?: boolean
  /** Gmail only: the gate has the separate read-only client's ID, so it can be signed in. */
  readClientConfigured?: boolean
  readStored?: boolean
}) {
  const scopes = connector?.scopes.map(scopeName).join(", ")
  const isConfigured = clientIdConfigured !== false
  const setUp = isSetUp(connector)
  const effectiveUri =
    redirectUri ?? "https://<host>.ts.net:8443/api/gate/connect/google/callback"

  return (
    <ConnectorCard
      id={id}
      title={displayName(id)}
      description={scopes === "" ? undefined : scopes}
      badges={
        isConfigured ? (
          <StatusBadge connector={connector} />
        ) : (
          <StatusChip tone="off" label="Not configured" />
        )
      }
    >
      <ProblemLine connectors={[connector]} />
      <Drift connectors={[connector]} onRepinned={actions.repinned} />
      {connector?.accountEmail !== undefined ? (
        <p className="font-mono text-sm break-all text-muted-foreground">
          {connector.accountEmail}
        </p>
      ) : null}
      {isConfigured ? (
        <div className="flex flex-wrap gap-2">
          <GoogleAction
            target={target}
            label={stored ? "Reconnect" : "Connect with Google"}
            actions={actions}
          />
          {setUp ? <RemoveButton id={id} onRemove={onRemove} /> : null}
        </div>
      ) : (
        <GoogleChecklist target={target} redirectUri={effectiveUri} />
      )}
      {readClientConfigured ? (
        <GoogleAction
          target="gmail-read"
          label={
            readStored
              ? "Reconnect read-only client"
              : "Connect read-only client"
          }
          actions={actions}
        />
      ) : null}
    </ConnectorCard>
  )
}

function BridgeCard({
  connector,
  calendar,
  actions,
  onRemove,
}: {
  connector: Connector | undefined
  /** Proton Calendar signs in with the same Bridge password, so it has no card of its own. */
  calendar: Connector | undefined
  actions: ConnectorActions
  onRemove: (id: string) => void
}) {
  const [pin, setPin] = React.useState("")
  const pinId = React.useId()
  return (
    <ConnectorCard
      id={PROTON}
      title="Proton (Bridge)"
      description="Proton Mail and Proton Calendar invitations · via Bridge on the Mac"
      badges={<StatusBadge connector={connector} />}
    >
      <ProblemLine connectors={[connector, calendar]} />
      <Drift connectors={[connector, calendar]} onRepinned={actions.repinned} />
      <CredentialField
        setUp={isSetUp(connector)}
        replaceLabel="Replace password or pin"
        label="Bridge password"
        submitLabel="Seal and connect"
        busyLabel="Sealing…"
        onSeal={(read) => actions.sealBridge(pin, read)}
        secondary={{
          label: "Change pin",
          busyLabel: "Changing…",
          run: () => actions.changePin(pin),
        }}
      >
        <Field>
          <FieldLabel htmlFor={pinId}>Certificate pin (SHA-256)</FieldLabel>
          <Input
            id={pinId}
            value={pin}
            onChange={(event) => setPin(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            className="font-mono"
          />
          <FieldDescription>
            Changing the pin deletes the stored Bridge password.
          </FieldDescription>
        </Field>
      </CredentialField>
      {isSetUp(connector) ? (
        <RemoveButton id={PROTON} onRemove={onRemove} />
      ) : null}
    </ConnectorCard>
  )
}

function SimpleFinCard({
  connector,
  actions,
}: {
  connector: Connector | undefined
  actions: ConnectorActions
}) {
  return (
    <ConnectorCard
      id={SIMPLEFIN}
      title="SimpleFIN"
      badges={<StatusBadge connector={connector} />}
    >
      <ProblemLine connectors={[connector]} />
      <Drift connectors={[connector]} onRepinned={actions.repinned} />
      <CredentialField
        setUp={isSetUp(connector)}
        replaceLabel="Replace setup token"
        label="Setup token"
        submitLabel="Seal and connect"
        busyLabel="Sealing…"
        onSeal={actions.sealSimpleFin}
      />
    </ConnectorCard>
  )
}

/** What a Connect attempt announces in its card. */
export function connectNotice(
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
    return { role: "status", text: `${name} connected. Health: healthy.` }
  return {
    role: "alert",
    text: `${name} did not pass its check. ${failureWhy(id, lastError)}`,
  }
}

/** Things and Apple Calendar & Reminders take no credential: one signed Connect turns them on. */
function NoCredentialCard({
  id,
  connector,
  actions,
}: {
  id: NoCredentialConnector
  connector: Connector | undefined
  actions: ConnectorActions
}) {
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<Notice | null>(null)

  async function connect() {
    setBusy(true)
    setNotice(null)
    const result = await actions.connect(id)
    if (result.kind !== "cancelled") setNotice(connectNotice(id, result))
    setBusy(false)
  }

  return (
    <ConnectorCard
      id={id}
      title={displayName(id)}
      badges={<StatusBadge connector={connector} />}
    >
      <ProblemLine connectors={[connector]} />
      <Drift connectors={[connector]} onRepinned={actions.repinned} />
      {connector !== undefined && disabledByDrift(connector) ? null : (
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          className="min-h-11 self-start"
          onClick={() => void connect()}
        >
          <PenLine aria-hidden />
          {busy
            ? "Connecting…"
            : connector?.enabled === true
              ? "Reconnect"
              : "Connect"}
        </Button>
      )}
      {notice === null ? null : (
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
      )}
    </ConnectorCard>
  )
}

/** Why Messages is not connected, per the reader state the gate reports; ready says nothing. */
export const MESSAGES_REASONS: Readonly<
  Record<NonNullable<GateConnectorSettings["messagesReader"]>, string>
> = {
  not_configured:
    "Not connected: the gate has no Messages reader configured (EIDO_MESSAGES_READER_SOCKET is not set).",
  unreachable:
    "Not connected: the Messages reader on the Mac is not answering.",
  no_full_disk_access:
    "Not connected: the Messages reader has no Full Disk Access on the Mac.",
  ready: "",
}

/** The header chip: the design's Ready and Needs access where the reader answers, else the gate's word. */
function MessagesBadge({
  connector,
  reader,
}: {
  connector: Connector | undefined
  reader: GateConnectorSettings["messagesReader"]
}) {
  if (reader === "ready") return <StatusChip tone="ok" label="Ready" />
  if (reader === "no_full_disk_access")
    return <StatusChip tone="warn" label="Needs access" />
  return reader === undefined ? (
    <StatusBadge connector={connector} />
  ) : (
    <StatusChip tone="off" label="Not connected" />
  )
}

function MessagesCard({
  connector,
  reader,
}: {
  connector: Connector | undefined
  reader: GateConnectorSettings["messagesReader"]
}) {
  const now = React.useContext(StatusTime)
  const access =
    reader === "ready"
      ? "Granted"
      : reader === "no_full_disk_access"
        ? "Missing"
        : null
  // Without a reader configured nothing about the connector's own row can be fixed first.
  const problem =
    reader !== "not_configured" &&
    connector !== undefined &&
    connectorProblem(connector, now) !== null
      ? connector
      : undefined
  return (
    <ConnectorCard
      id="messages"
      title={displayName("messages")}
      badges={<MessagesBadge connector={connector} reader={reader} />}
    >
      <p
        role="status"
        data-region="messages-reader"
        className="text-sm text-muted-foreground"
      >
        {reader === undefined || problem !== undefined
          ? ""
          : MESSAGES_REASONS[reader]}
      </p>
      {problem === undefined ? null : (
        <ProblemLine connectors={[problem]} link />
      )}
      {access === null ? null : (
        <p className="flex items-center justify-between gap-2 text-sm">
          <span>Full Disk Access</span>
          <Badge
            variant="outline"
            data-region="messages-full-disk-access"
            className={access === "Missing" ? TONES.warn : TONES.ok}
          >
            {access}
          </Badge>
        </p>
      )}
      <Link
        href="/admin/connectors/messages"
        className={`${buttonVariants({ variant: "outline" })} min-h-11 self-start`}
      >
        Allowed conversations
      </Link>
    </ConnectorCard>
  )
}

function FoldersCard({
  folders,
  connector,
}: {
  folders: number | null
  connector: Connector | undefined
}) {
  return (
    <ConnectorCard
      id="files"
      title="Local folders"
      description={
        folders === null
          ? undefined
          : `${folders} ${folders === 1 ? "folder" : "folders"}`
      }
      badges={null}
    >
      <ProblemLine connectors={[connector]} link />
      <Link
        href="/settings/folders/edit"
        className={`${buttonVariants({ variant: "outline" })} min-h-11 self-start`}
      >
        Allowed folders
      </Link>
    </ConnectorCard>
  )
}

/** The remove confirmation: a Dialog on desktop, a bottom Sheet on phones. Escape cancels. */
function RemoveConfirm({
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

/** The page for a state; pure, so every designed state renders on its own. */
export function AdminConnectorsBody(
  props: React.ComponentProps<typeof ConnectorCards>
) {
  const { state } = props
  return (
    <StatusTime
      value={statusTime(state.status === "ready" ? state.asOf : undefined)}
    >
      <ConnectorCards {...props} />
    </StatusTime>
  )
}

function ConnectorCards({
  state,
  notice,
  actions,
  onRetry,
}: {
  state: AdminConnectorsState
  notice: Notice | null
  actions: ConnectorActions
  onRetry: () => void
}) {
  const [removing, setRemoving] = React.useState<string | null>(null)
  if (state.status === "unreachable")
    return <AdminUnreachable onRetry={onRetry} />
  if (state.status === "error")
    return (
      <AdminError
        message="Could not read the connectors from the gate."
        onRetry={onRetry}
      />
    )
  if (state.status === "loading")
    return (
      <div className="flex flex-col gap-3">
        <p role="status" className="text-sm text-muted-foreground">
          Loading connectors…
        </p>
        <AdminConnectorsSkeleton />
      </div>
    )
  const find = (name: string) => state.connectors.find((c) => c.name === name)
  return (
    <div className="flex flex-col gap-4">
      <p
        role="status"
        data-region="admin-connectors-notice"
        className="text-sm text-muted-foreground"
      >
        {notice?.role === "status" ? notice.text : ""}
      </p>
      {notice?.role === "alert" ? (
        <p role="alert" className="text-sm text-destructive">
          {notice.text}
        </p>
      ) : null}
      <GoogleCard
        target="gmail"
        id="gmail"
        connector={find("gmail")}
        actions={actions}
        onRemove={setRemoving}
        redirectUri={state.googleRedirectUri}
        clientIdConfigured={
          state.googleTargets?.["gmail"]?.clientIdConfigured ??
          find("gmail")?.clientIdConfigured
        }
        stored={state.googleTargets?.["gmail"]?.credentialStored}
        readClientConfigured={
          state.googleTargets?.["gmail-read"]?.clientIdConfigured === true
        }
        readStored={state.googleTargets?.["gmail-read"]?.credentialStored}
      />
      <GoogleCard
        target="drive"
        id="drive"
        connector={find("drive")}
        actions={actions}
        onRemove={setRemoving}
        redirectUri={state.googleRedirectUri}
        clientIdConfigured={
          state.googleTargets?.["drive"]?.clientIdConfigured ??
          find("drive")?.clientIdConfigured
        }
        stored={state.googleTargets?.["drive"]?.credentialStored}
      />
      <BridgeCard
        connector={find(PROTON)}
        calendar={find("proton-calendar")}
        actions={actions}
        onRemove={setRemoving}
      />
      <SimpleFinCard connector={find(SIMPLEFIN)} actions={actions} />
      <FoldersCard folders={state.folders} connector={find("files")} />
      <NoCredentialCard
        id={THINGS}
        connector={find(THINGS)}
        actions={actions}
      />
      <NoCredentialCard id={APPLE} connector={find(APPLE)} actions={actions} />
      <MessagesCard
        connector={find("messages")}
        reader={state.messagesReader}
      />
      <RemoveConfirm
        id={removing}
        onConfirm={(id) => {
          setRemoving(null)
          actions.remove(id)
        }}
        onCancel={() => setRemoving(null)}
      />
    </div>
  )
}

const subscribeNever = () => () => undefined
const currentSearch = () => window.location.search
const serverSearch = () => ""

/** Loads the connectors and the folder count, and wires each card to the gate. */
export function AdminConnectorsView({
  navigate = (url: string) => window.location.assign(url),
}: {
  /** Where Google's consent address goes; the browser's location by default. */
  navigate?: (url: string) => void
}) {
  const admin = useAdmin()
  const [state, setState] = React.useState<AdminConnectorsState>({
    status: "loading",
  })
  const [notice, setNotice] = React.useState<Notice | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  const { sessionEnded } = admin

  const search = React.useSyncExternalStore(
    subscribeNever,
    currentSearch,
    serverSearch
  )
  const landing = React.useMemo(() => {
    const found = readGoogleLanding(search)
    return found === null
      ? null
      : ({
          role: found.kind === "connected" ? "status" : "alert",
          text: landingMessage(found),
        } satisfies Notice)
  }, [search])

  React.useEffect(() => {
    const controller = new AbortController()
    void Promise.all([
      loadConnectors(controller.signal),
      loadFileRoots(controller.signal),
    ]).then(([connectors, roots]) => {
      if (controller.signal.aborted) return
      if (connectors.status === "unauthenticated") {
        sessionEnded()
        return
      }
      if (connectors.status === "offline") setState({ status: "unreachable" })
      else if (connectors.status === "error") setState({ status: "error" })
      else
        setState({
          status: "ready",
          connectors: connectors.connectors,
          folders: roots.status === "ready" ? roots.value.roots.length : null,
          ...(connectors.asOf === undefined ? {} : { asOf: connectors.asOf }),
          ...(connectors.googleRedirectUri === undefined
            ? {}
            : { googleRedirectUri: connectors.googleRedirectUri }),
          ...(connectors.googleTargets === undefined
            ? {}
            : { googleTargets: connectors.googleTargets }),
          ...(connectors.messagesReader === undefined
            ? {}
            : { messagesReader: connectors.messagesReader }),
        })
    })
    return () => controller.abort()
  }, [attempt, sessionEnded])

  // The cards render after the load, so the browser cannot scroll to a `#connector-…` link itself.
  const loaded = state.status === "ready"
  React.useEffect(() => {
    if (!loaded) return
    const target = decodeURIComponent(window.location.hash.slice(1))
    if (target !== "") document.getElementById(target)?.scrollIntoView()
  }, [loaded])

  const reload = React.useCallback(() => setAttempt((n) => n + 1), [])
  const retry = React.useCallback(() => {
    setState({ status: "loading" })
    reload()
  }, [reload])
  useRetryOnReturn(
    state.status === "unreachable" || state.status === "error",
    retry
  )

  const actions = React.useMemo<ConnectorActions>(() => {
    const reloaded = async (result: Promise<SecretResult>) => {
      const outcome = await result
      if (outcome.kind === "sealed") reload()
      return outcome
    }
    return {
      repinned: reload,
      sealBridge: (pin, read) =>
        reloaded(sealBridgePassword(admin.signed, pin, read)),
      changePin: (pin) => reloaded(changeBridgePin(admin.signed, pin)),
      sealSimpleFin: (read) => reloaded(sealSimpleFin(admin.signed, read)),
      prepareGoogle,
      startGoogle: (target, prepared, read) =>
        startGoogle(admin.signed, target, prepared, read, navigate),
      connect: async (id) => {
        const result = await connectNoCredential(admin.signed, id)
        if (result.kind === "connected") reload()
        return result
      },
      remove: (id) => {
        void (async () => {
          const copy = removeCopy(id)
          const outcome = await admin.elevated(copy.button, () =>
            removeConnector(id)
          )
          if (outcome.kind === "cancelled") return
          if (outcome.kind === "ok") {
            setNotice({ role: "status", text: `${displayName(id)} removed.` })
            reload()
          } else if (outcome.kind !== "expired")
            setNotice({
              role: "alert",
              text: `Could not remove ${displayName(id)}: ${removeFailure(outcome)}.`,
            })
        })()
      },
    }
  }, [admin, navigate, reload])

  return (
    <AdminConnectorsBody
      state={state}
      notice={notice ?? landing}
      actions={actions}
      onRetry={retry}
    />
  )
}
