"use client"

import { ChevronRight } from "lucide-react"
import * as React from "react"

import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { Field, FieldDescription, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import { BankAccounts } from "@/components/bank-accounts"
import { DriftReview, UpdateReview } from "@/components/connector-drift-review"
import { EntityQuestion } from "@/components/connector-entity-question"
import {
  CredentialField,
  GoogleButton,
  GoogleChecklist,
  GoogleSteps,
  NoticeLine,
  scopeName,
  useConnect,
  useGoogleSignIn,
  type ConnectorActions,
} from "@/components/connector-sign-in"
import { ActionButton } from "@/components/setup/action-button"
import { useOpenThing } from "@/components/things/context"
import { Dot, ThingRow, ThingRows, type Mark } from "@/components/things/marks"
import {
  APPLE,
  PROTON,
  SIMPLEFIN,
  THINGS,
  type GoogleTarget,
  type NoCredentialConnector,
} from "@/lib/admin/connectors"
import { VENDOR_LABELS } from "@/lib/admin/inference"
import {
  connectionsChanged,
  PASS_CONNECTION,
  PROTON_DRIVE_CONNECTION,
  shortTime,
  type Connection,
  type ConnectionsData,
} from "@/lib/connections"
import {
  awaitsUpdate,
  breakerLabel,
  disabledByDrift,
  displayName,
  formatDate,
  formatDateTime,
  invitationsWait,
  sessionUnavailable,
  statusTime,
  type Connector,
  type SyncOutcome,
} from "@/lib/connectors"
import {
  handlesOf,
  loadConversations,
  type ConversationsLoad,
} from "@/lib/messages-conversations"

/** How many folders, conversations, keys or accounts a card lists before "N more". */
const CARD_ROWS = 3

type PanelProps = {
  connection: Connection
  data: ConnectionsData
  actions: ConnectorActions
  /** Full size: also what is rarely needed, such as Reconnect, Remove and the gate's own record. */
  full: boolean
}

const DOTS: Readonly<Record<Connection["mark"], Mark>> = {
  so: "so",
  waits: "waits",
  stopped: "stopped",
  none: "past",
}

/** The connections whose names are plural words; Things is an app. */
const PLURAL: ReadonlySet<string> = new Set(["files", "messages"])

function titleOf({ id, name, mark, needsYou }: Connection): string {
  const plural = PLURAL.has(id)
  const be = plural ? "are" : "is"
  if (mark === "none") return `${name} ${be} not connected`
  if (mark === "waits") return `${name} ${plural ? "wait" : "waits"} for you`
  if (mark === "stopped")
    return needsYou ? `${name} stopped` : `${name} ${be} paused`
  return `${name} ${be} working`
}

/** How the connection stands, when it last worked, and the one thing to do about it. */
function Standing({
  connection,
  data,
  children,
}: {
  connection: Connection
  data: ConnectionsData
  children?: React.ReactNode
}) {
  const { mark, needsYou, why, fix, nextTry, lastWorkedAt } = connection
  const row = (
    <ThingRow
      mark={
        <Dot mark={mark === "stopped" && !needsYou ? "past" : DOTS[mark]} />
      }
      title={titleOf(connection)}
      detail={
        why === undefined &&
        lastWorkedAt === undefined &&
        nextTry === undefined ? undefined : (
          <>
            {why === undefined ? null : (
              <span data-slot="connection-why" className="block">
                {why}
              </span>
            )}
            {lastWorkedAt === undefined ? null : (
              <span className="block">
                Last worked{" "}
                <time
                  dateTime={lastWorkedAt}
                  title={formatDateTime(lastWorkedAt)}
                >
                  {shortTime(lastWorkedAt, statusTime(data.gate.asOf))}
                </time>
              </span>
            )}
            {nextTry === undefined ? null : (
              <span className="block">Next try {nextTry}</span>
            )}
          </>
        )
      }
    >
      {children}
    </ThingRow>
  )
  return fix === undefined ? (
    row
  ) : (
    <>
      {row}
      <ActionButton action={fix} primary={false} onDone={connectionsChanged} />
    </>
  )
}

/** The re-pin a connection waits for, one at a time where several connectors are behind it. */
function Review({ connection, actions }: PanelProps) {
  const drifted = connection.connectors.find(disabledByDrift)
  if (drifted !== undefined)
    return (
      <DriftReview
        key={drifted.name}
        connector={drifted}
        onRepinned={actions.repinned}
      />
    )
  const updatable = connection.connectors.find(awaitsUpdate)
  return updatable === undefined ? null : (
    <UpdateReview
      key={updatable.name}
      connector={updatable}
      onRepinned={actions.repinned}
    />
  )
}

/** Rows of what a connection may read, with the rest one press away. */
function Options({
  label,
  rows,
  full,
  onMore,
}: {
  label: string
  rows: readonly { id: string; title: string; detail?: string }[]
  full: boolean
  onMore: () => void
}) {
  if (rows.length === 0) return null
  const shown = full ? rows : rows.slice(0, CARD_ROWS)
  return (
    <div className="flex flex-col">
      <ThingRows aria-label={label}>
        {shown.map(({ id, title, detail }) => (
          <li key={id}>
            <ThingRow title={title} detail={detail} />
          </li>
        ))}
      </ThingRows>
      {rows.length > shown.length ? (
        <Button
          variant="link"
          className="min-h-11 self-start px-0"
          onClick={onMore}
        >
          {rows.length - shown.length} more
        </Button>
      ) : null}
    </div>
  )
}

/** Opens a connection's own thing, where its choices are made. */
function OpenButton({
  connection,
  label,
  what,
  onOpen,
}: {
  connection: Connection
  label: string
  /** What it opens, said after the label to a screen reader only. */
  what: string
  onOpen: () => void
}) {
  return (
    <Button
      variant={connection.mark === "none" ? "default" : "outline"}
      className="min-h-11"
      onClick={onOpen}
    >
      {label}
      <span className="sr-only"> {what}</span>
    </Button>
  )
}

const refused = (connector: Connector | undefined): boolean =>
  connector?.lastError === "auth_failed"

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
      Remove
    </Button>
  )
}

function GooglePanel({
  target,
  ...props
}: PanelProps & { target: Exclude<GoogleTarget, "gmail-read"> }) {
  const { connection, data, actions, full } = props
  const open = useOpenThing()
  const signIn = useGoogleSignIn(target, actions)
  const readOnly = useGoogleSignIn("gmail-read", actions)
  const targets = data.gate.googleTargets
  const connector = connection.connectors[0]
  const setUp = connector !== undefined
  const configured =
    targets?.[target]?.clientIdConfigured ??
    data.gate.connectors.find(({ name }) => name === target)
      ?.clientIdConfigured ??
    true
  const stored = targets?.[target]?.credentialStored ?? setUp
  const needed = !setUp || refused(connector)
  const readClient = target === "gmail" ? targets?.["gmail-read"] : undefined
  return (
    <>
      <Standing connection={connection} data={data}>
        {!configured ? (
          full ? null : (
            <Button
              className="min-h-11"
              onClick={() =>
                open("connections", { connector: target }, { full: true })
              }
            >
              Set up
            </Button>
          )
        ) : needed || full ? (
          <GoogleButton
            signIn={signIn}
            label={!stored ? "Connect" : needed ? "Sign in" : "Reconnect"}
            variant={needed ? "default" : "outline"}
          />
        ) : null}
      </Standing>
      <GoogleSteps signIn={signIn} />
      <Review {...props} />
      <Question {...props} />
      {full && !configured ? (
        <GoogleChecklist
          target={target}
          redirectUri={data.gate.googleRedirectUri}
        />
      ) : null}
      {full && connector !== undefined ? (
        <ThingRow
          title={connector.accountEmail ?? "What it may do"}
          detail={connector.scopes.map(scopeName).join(", ")}
        >
          <RemoveButton id={target} onRemove={actions.remove} />
        </ThingRow>
      ) : null}
      {full && readClient?.clientIdConfigured === true ? (
        <>
          <ThingRow
            title="Read-only client"
            detail={
              (readClient.credentialStored ?? setUp)
                ? "Signed in"
                : "Not signed in"
            }
          >
            <GoogleButton
              signIn={readOnly}
              label={
                (readClient.credentialStored ?? setUp) ? "Reconnect" : "Connect"
              }
              variant="outline"
            />
          </ThingRow>
          <GoogleSteps signIn={readOnly} />
        </>
      ) : null}
    </>
  )
}

/** Opens a connection's secret field, and says what sealing it came to once it is closed again. */
function useCredential() {
  const [asking, setAsking] = React.useState(false)
  const [sealed, setSealed] = React.useState<string | null>(null)
  return {
    asking,
    sealed,
    ask: () => {
      setSealed(null)
      setAsking(true)
    },
    close: (message?: string) => {
      setSealed(message ?? null)
      setAsking(false)
    },
  }
}

function SealedLine({ message }: { message: string | null }) {
  return (
    <NoticeLine
      notice={message === null ? null : { role: "status", text: message }}
    />
  )
}

function ProtonPanel(props: PanelProps) {
  const { connection, data, actions, full } = props
  const credential = useCredential()
  const [pin, setPin] = React.useState("")
  const pinId = React.useId()
  const setUp = connection.connectors.length > 0
  const wrong = connection.connectors.some(refused)
  return (
    <>
      <Standing connection={connection} data={data}>
        {credential.asking || (setUp && !wrong && !full) ? null : (
          <Button
            variant={setUp && !wrong ? "outline" : "default"}
            className="min-h-11"
            onClick={credential.ask}
          >
            {!setUp
              ? "Connect"
              : wrong
                ? "Enter password"
                : "Replace password or pin"}
          </Button>
        )}
      </Standing>
      <SealedLine message={credential.sealed} />
      {credential.asking ? (
        <CredentialField
          setUp={setUp}
          label="Bridge password"
          submitLabel="Seal and connect"
          busyLabel="Sealing…"
          onSeal={(read) => actions.sealBridge(pin, read)}
          onClose={credential.close}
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
      ) : null}
      {connection.connectors.some(invitationsWait) ? (
        <p className="text-sm">
          Invitations wait while Bridge is paused. They are sent when it
          recovers.
        </p>
      ) : null}
      <Review {...props} />
      <Question {...props} />
      {full && setUp ? (
        <div>
          <RemoveButton id={PROTON} onRemove={actions.remove} />
        </div>
      ) : null}
    </>
  )
}

function BankPanel(props: PanelProps) {
  const { connection, data, actions, full } = props
  const open = useOpenThing()
  const credential = useCredential()
  const connector = connection.connectors[0]
  const setUp = connector !== undefined
  const needed = !setUp || refused(connector)
  return (
    <>
      <Standing connection={connection} data={data}>
        {credential.asking || (!needed && !full) ? null : (
          <Button
            variant={needed ? "default" : "outline"}
            className="min-h-11"
            onClick={credential.ask}
          >
            {!setUp ? "Connect" : needed ? "New token" : "Replace setup token"}
          </Button>
        )}
      </Standing>
      <SealedLine message={credential.sealed} />
      {credential.asking ? (
        <CredentialField
          setUp={setUp}
          label="Setup token"
          submitLabel="Seal and connect"
          busyLabel="Sealing…"
          onSeal={actions.sealSimpleFin}
          onClose={credential.close}
        />
      ) : null}
      <Review {...props} />
      <BankAccounts
        {...(full ? {} : { limit: CARD_ROWS })}
        onMore={() =>
          open("connections", { connector: SIMPLEFIN }, { full: true })
        }
      />
    </>
  )
}

/** Things and the Mac's Calendar and Reminders: one signed Connect turns them on or tries again. */
function MacAppPanel({
  id,
  ...props
}: PanelProps & { id: NoCredentialConnector }) {
  const { connection, data, actions, full } = props
  const { busy, notice, connect } = useConnect(id, actions)
  const { mark, needsYou } = connection
  const drifted = connection.connectors.some(disabledByDrift)
  const works = mark === "so" || mark === "waits"
  const label =
    mark === "none"
      ? "Connect"
      : mark === "stopped" && !needsYou
        ? "Try again"
        : "Reconnect"
  return (
    <>
      <Standing connection={connection} data={data}>
        {drifted || (works && !full) ? null : (
          <Button
            variant={works ? "outline" : "default"}
            disabled={busy}
            className="min-h-11"
            onClick={connect}
          >
            {busy ? "Connecting…" : label}
          </Button>
        )}
      </Standing>
      <NoticeLine notice={notice} />
      <Review {...props} />
      <Question {...props} />
    </>
  )
}

function FoldersPanel(props: PanelProps) {
  const { connection, data, full } = props
  const open = useOpenThing()
  const roots = data.roots ?? []
  const edit = () => open("folders", {}, { full: true })
  return (
    <>
      <Standing connection={connection} data={data}>
        <OpenButton
          connection={connection}
          label="Choose"
          what="folders"
          onOpen={edit}
        />
      </Standing>
      <Review {...props} />
      {data.roots === null ? (
        <p role="alert" className="text-sm">
          Could not read the allowed folders from the gate.
        </p>
      ) : null}
      <Options
        label="Allowed folders"
        rows={roots.map(({ id, root }) => ({
          id,
          title: id,
          detail: root.path,
        }))}
        full={full}
        onMore={edit}
      />
      {full && roots.length > 0 ? (
        <Button
          variant="outline"
          className="min-h-11 self-start"
          onClick={() => open("folders-review", {}, { full: true })}
        >
          Check them again
        </Button>
      ) : null}
    </>
  )
}

const CONVERSATION_FAILURES: Readonly<
  Record<Exclude<ConversationsLoad["status"], "ready">, string>
> = {
  expired: "Sign in again to see the conversations.",
  "no-access": "The Messages reader has no Full Disk Access on the Mac.",
  unreachable: "The conversations could not be read.",
}

function MessagesPanel(props: PanelProps) {
  const { connection, data, full } = props
  const open = useOpenThing()
  const reader = data.gate.messagesReader
  const readable = reader === undefined || reader === "ready"
  const [load, setLoad] = React.useState<ConversationsLoad | null>(null)
  React.useEffect(() => {
    if (!readable) return
    const controller = new AbortController()
    void loadConversations(controller.signal).then((next) => {
      if (!controller.signal.aborted) setLoad(next)
    })
    return () => controller.abort()
    // Read again with the rest, so a list signed meanwhile shows.
  }, [readable, data])
  const choose = () => open("messages", {}, { full: true })
  const allowed =
    load?.status === "ready"
      ? load.conversations.filter(({ approved }) => approved)
      : []
  return (
    <>
      <Standing connection={connection} data={data}>
        {connection.mark === "none" && !readable ? (
          // Its reader is put in on the Mac, one step at a time.
          <OpenButton
            connection={connection}
            label="Set up"
            what="Messages"
            onOpen={() => open("setup", { feature: "messages" })}
          />
        ) : (
          <OpenButton
            connection={connection}
            label="Choose"
            what="conversations"
            onOpen={choose}
          />
        )}
      </Standing>
      <Review {...props} />
      {full && (reader === "ready" || reader === "no_full_disk_access") ? (
        <ThingRow
          title="Full Disk Access"
          detail={reader === "ready" ? "Granted" : "Missing"}
        />
      ) : null}
      {load === null ? null : load.status !== "ready" ? (
        <p role="alert" className="text-sm">
          {CONVERSATION_FAILURES[load.status]}
        </p>
      ) : allowed.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          No conversations allowed yet.
        </p>
      ) : (
        <Options
          label="Allowed conversations"
          rows={allowed.map(({ conversation }) => {
            const handles = handlesOf(conversation)
            return conversation.style === "group" &&
              conversation.displayName !== null
              ? {
                  id: conversation.guid,
                  title: conversation.displayName,
                  detail: handles,
                }
              : { id: conversation.guid, title: handles }
          })}
          full={full}
          onMore={choose}
        />
      )}
    </>
  )
}

function PassPanel({ connection, data, full }: PanelProps) {
  const open = useOpenThing()
  const choose = () => open("pass", {}, { full: true })
  return (
    <>
      <Standing connection={connection} data={data}>
        <OpenButton
          connection={connection}
          label={connection.mark === "none" ? "Connect" : "Choose"}
          what={connection.mark === "none" ? "a password manager" : "keys"}
          onOpen={choose}
        />
      </Standing>
      <Options
        label={`Keys read from ${connection.name}`}
        rows={
          data.pass.status === "ready"
            ? data.pass.view.settings.keys.map((key) => ({
                id: key.vendor,
                title: VENDOR_LABELS[key.vendor],
                detail: key.title,
              }))
            : []
        }
        full={full}
        onMore={choose}
      />
    </>
  )
}

function ProtonDrivePanel({ connection, data, full }: PanelProps) {
  const open = useOpenThing()
  const choose = () => open("drive", {}, { full: true })
  const view = data.drive.status === "ready" ? data.drive.view : null
  return (
    <>
      <Standing connection={connection} data={data}>
        <OpenButton
          connection={connection}
          label={connection.mark === "none" ? "Add" : "Choose"}
          what={connection.mark === "none" ? "a folder" : "folders"}
          onOpen={choose}
        />
      </Standing>
      <Options
        label="Shared folders"
        rows={(view?.settings.folders ?? []).map(({ id, name }) => ({
          id,
          title: name,
          ...(view?.locked.includes(id) === true ? { detail: "No link" } : {}),
        }))}
        full={full}
        onMore={choose}
      />
    </>
  )
}

/** A connector this app has no sign-in for: how it stands, and its review. */
function OtherPanel(props: PanelProps) {
  return (
    <>
      <Standing connection={props.connection} data={props.data} />
      <Review {...props} />
      <Question {...props} />
    </>
  )
}

/** What the accounts count as, asked when core could not store a sync without it. */
function Question({ connection, data }: PanelProps) {
  const unsorted = connection.connectors.find(({ name }) =>
    data.sync.some(
      (last) =>
        last.name === name &&
        last.outcome === "failed" &&
        last.reason === "entity_required"
    )
  )
  return unsorted === undefined ? null : (
    <EntityQuestion connector={displayName(unsorted.name)} />
  )
}

function Fact({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-sm break-words">{children}</dd>
    </div>
  )
}

/** What the gate keeps about a connector, for whoever debugs it: closed until asked for. */
function ConnectorRecord({
  connector,
  sync,
}: {
  connector: Connector
  sync: SyncOutcome | undefined
}) {
  return (
    <Collapsible>
      <CollapsibleTrigger
        render={
          <Button
            variant="ghost"
            className="group/details h-auto min-h-11 max-w-full px-0 whitespace-normal"
          />
        }
      >
        <ChevronRight
          aria-hidden
          className="transition-transform group-data-panel-open/details:rotate-90"
        />
        {displayName(connector.name)} details
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-3 pt-1">
        {connector.lastError ? (
          <p className="text-sm break-words" data-testid="last-error">
            Last error: {connector.lastError}
          </p>
        ) : null}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 @md:grid-cols-3">
          {sync ? (
            <Fact label="Last core sync">
              <time dateTime={sync.at}>{formatDateTime(sync.at)}</time>
            </Fact>
          ) : null}
          {sessionUnavailable(connector) ? null : (
            <Fact label="Failures">{connector.consecutiveFailures}</Fact>
          )}
          <Fact label="Breaker">{breakerLabel(connector.health)}</Fact>
          <Fact label="Next probe">
            {connector.nextAttemptAt ? (
              <time dateTime={connector.nextAttemptAt}>
                {formatDateTime(connector.nextAttemptAt)}
              </time>
            ) : (
              "None scheduled"
            )}
          </Fact>
          <Fact label="Pinned">
            <time dateTime={connector.pinnedAt}>
              {formatDate(connector.pinnedAt)}
            </time>
          </Fact>
        </dl>
        {connector.manifestHash ? (
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">Manifest</span>
            <code className="font-mono text-xs break-all">
              {connector.manifestHash}
            </code>
          </div>
        ) : null}
        {connector.scopes.length > 0 ? (
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">Scopes</span>
            <ul className="flex flex-col gap-0.5 text-xs break-all">
              {connector.scopes.map((scope) => (
                <li key={scope}>{scope}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  )
}

function PanelBody(props: PanelProps) {
  const { id } = props.connection
  switch (id) {
    case "gmail":
    case "drive":
      return <GooglePanel {...props} target={id} />
    case PROTON:
      return <ProtonPanel {...props} />
    case SIMPLEFIN:
      return <BankPanel {...props} />
    case THINGS:
    case APPLE:
      return <MacAppPanel {...props} id={id} />
    case "files":
      return <FoldersPanel {...props} />
    case "messages":
      return <MessagesPanel {...props} />
    case PASS_CONNECTION:
      return <PassPanel {...props} />
    case PROTON_DRIVE_CONNECTION:
      return <ProtonDrivePanel {...props} />
    default:
      return <OtherPanel {...props} />
  }
}

/** The chosen connection: how it stands, the one thing to do, and its options. */
export function ConnectionPanel(props: PanelProps) {
  const { connection, data, full } = props
  const open = useOpenThing()
  const readClient = data.gate.googleTargets?.["gmail-read"]
  const hasMore =
    connection.connectors.length > 0 ||
    (connection.id === "gmail" && readClient?.clientIdConfigured === true)
  return (
    <section
      aria-label={connection.name}
      className="@container flex flex-col gap-3"
    >
      <PanelBody {...props} />
      {full
        ? connection.connectors.map((connector) => (
            <ConnectorRecord
              key={connector.name}
              connector={connector}
              sync={data.sync.find(({ name }) => name === connector.name)}
            />
          ))
        : null}
      {!full && hasMore ? (
        <Button
          variant="link"
          className="min-h-11 self-start px-0"
          onClick={() =>
            open("connections", { connector: connection.id }, { full: true })
          }
        >
          All settings
        </Button>
      ) : null}
    </section>
  )
}
