"use client"

import { LogOut, Mail, Pencil, Plus, X } from "lucide-react"
import Link from "next/link"
import * as React from "react"

import { Badge } from "@eido/ui/components/badge"
import { Button, buttonVariants } from "@eido/ui/components/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@eido/ui/components/select"
import { InfoTip } from "@/components/info-tip"
import {
  AddressDialog,
  EntityDialog,
  YouDialog,
  type AddressTarget,
} from "@/components/profile-dialogs"
import {
  Group,
  LoadingRows,
  LoadProblem,
  OpenFull,
} from "@/components/settings-parts"
import type { ThingSize } from "@/components/things/context"
import { ThingRow, ThingRows } from "@/components/things/marks"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { interceptSignOut } from "@/lib/auth/sign-out"
import {
  FIELD_MESSAGES,
  accountRows,
  accountText,
  loadProfilePage,
  saveDefaultEntity,
  saveProfile,
  type AccountRow,
  type Entity,
  type ProfilePageData,
} from "@/lib/profile"
import { thingHref } from "@/lib/things"

type ProfileState =
  | { status: "loading" }
  | { status: "unreachable" }
  | { status: "ready"; data: ProfilePageData }

function useProfilePage(): {
  state: ProfileState
  retry: () => void
  /** After a write: this card and any other of its kind read again. */
  saved: () => void
} {
  const [state, setState] = React.useState<ProfileState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    const controller = new AbortController()
    void loadProfilePage(controller.signal).then((next) => {
      if (!controller.signal.aborted) setState(keepShown<ProfileState>(next))
    })
    return () => controller.abort()
  }, [attempt])

  const retry = React.useCallback(() => {
    setState({ status: "loading" })
    setAttempt((n) => n + 1)
  }, [])
  /** Reads again behind what is shown. */
  const refresh = React.useCallback(() => setAttempt((n) => n + 1), [])
  useRefreshOnReturn(refresh)
  const tellOthers = useSettingsChanged(refresh)
  const saved = React.useCallback(() => {
    refresh()
    tellOthers()
  }, [refresh, tellOthers])
  return { state, retry, saved }
}

const iconButton =
  "size-11 shrink-0 rounded-full text-muted-foreground hover:text-foreground"

function EditButton({
  label,
  onClick,
  children,
}: {
  label: string
  onClick: () => void
  children?: React.ReactNode
}) {
  return (
    <Button
      variant="ghost"
      className="min-h-11 shrink-0 gap-1.5"
      aria-label={label}
      onClick={onClick}
    >
      <Pencil aria-hidden className="size-4" />
      {children ?? "Edit"}
    </Button>
  )
}

const value = "min-w-0 max-w-3/5 text-right text-sm break-words"

/** Name, time zone and sign-off, edited together in one dialog. */
function YouRows({ data }: { data: ProfilePageData }) {
  const { profile } = data
  if (profile === null) return null
  return (
    <>
      <li>
        <ThingRow title="Name">
          <span className={value}>{profile.displayName}</span>
        </ThingRow>
      </li>
      <li>
        <ThingRow title="Sign-off">
          <span className={`${value} whitespace-pre-wrap`}>
            {profile.signature === "" ? (
              <span className="text-muted-foreground">None</span>
            ) : (
              profile.signature
            )}
          </span>
        </ThingRow>
      </li>
      <li>
        <ThingRow title="Time zone">
          <span className={value}>{profile.timezone}</span>
        </ThingRow>
      </li>
    </>
  )
}

const mailMark = (
  <Mail aria-hidden className="size-4 shrink-0 text-muted-foreground" />
)

const toConnections = (
  <Link
    href={thingHref("connections")}
    className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
  >
    Connections
  </Link>
)

/** Every account eido sends email from. Connections is where one is added or signed in again. */
function SendsFrom({ accounts }: { accounts: ProfilePageData["sendsFrom"] }) {
  if (accounts === null || accounts.length === 0)
    return (
      <li>
        <ThingRow
          mark={mailMark}
          title={
            accounts === null
              ? "Could not check what sends your email"
              : "No account sends your email"
          }
        >
          {toConnections}
        </ThingRow>
      </li>
    )
  return accounts.map(({ name, address, waits }) => (
    <li key={name}>
      <ThingRow
        mark={mailMark}
        title={address ?? name}
        detail={
          waits
            ? `${name} waits for you before it can send`
            : `Sends your email with ${name}`
        }
      >
        {waits ? toConnections : null}
      </ThingRow>
    </li>
  ))
}

/** Sign out is a plain link, never a prefetched one. */
function SignOut() {
  return (
    <a
      href="/auth/logout"
      onClick={interceptSignOut}
      className={`${buttonVariants({ variant: "outline" })} min-h-11`}
    >
      <LogOut aria-hidden />
      Sign out
    </a>
  )
}

function Addresses({
  profile,
  onAddress,
  onChanged,
}: {
  profile: NonNullable<ProfilePageData["profile"]>
  onAddress: (target: AddressTarget) => void
  onChanged: () => void
}) {
  const [removing, setRemoving] = React.useState<string | null>(null)
  const [removeFailed, setRemoveFailed] = React.useState(false)

  async function removeAddress(index: number) {
    if (removing) return
    const target = profile.addresses[index]
    if (!target) return
    setRemoving(target.address)
    setRemoveFailed(false)
    const result = await saveProfile({
      addresses: profile.addresses.filter((_, i) => i !== index),
    })
    setRemoving(null)
    if (result.status === "saved") onChanged()
    else setRemoveFailed(true)
  }

  return (
    <Group
      title="Your email addresses"
      action={
        <Button
          variant="outline"
          className="min-h-11"
          onClick={() => onAddress({ index: null })}
        >
          <Plus aria-hidden />
          Add email
        </Button>
      }
    >
      <ThingRows>
        {profile.addresses.map((entry, index) => (
          <li key={entry.address}>
            <ThingRow mark={mailMark} title={entry.address}>
              <span className="flex shrink-0">
                <Button
                  variant="ghost"
                  className={iconButton}
                  aria-label={`Edit ${entry.address}`}
                  onClick={() => onAddress({ index })}
                >
                  <Pencil aria-hidden className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  className={iconButton}
                  aria-label={`Remove ${entry.address}`}
                  disabled={removing !== null}
                  onClick={() => void removeAddress(index)}
                >
                  <X aria-hidden className="size-4" />
                </Button>
              </span>
            </ThingRow>
          </li>
        ))}
      </ThingRows>
      {removeFailed ? (
        <p role="alert" className="text-sm text-destructive">
          {FIELD_MESSAGES.generic}
        </p>
      ) : null}
    </Group>
  )
}

function AccountChips({ rows }: { rows: readonly AccountRow[] }) {
  return (
    <ul className="flex flex-wrap gap-1.5">
      {rows.map((row) => (
        <li key={`${row.connector}/${row.accountRef}`}>
          <Badge variant="outline" className="h-auto min-h-5 whitespace-normal">
            {accountText(row)}
          </Badge>
        </li>
      ))}
    </ul>
  )
}

/** Selecting this clears the default; entity ids are UUIDs, so it cannot collide with one. */
const NO_DEFAULT = "none"

function DefaultEntityControl({
  entities,
  defaultEntityId,
  onChanged,
}: {
  entities: readonly Entity[]
  defaultEntityId: string | null | undefined
  onChanged: () => void
}) {
  const labelId = React.useId()
  /** The id being saved; `NO_DEFAULT` while clearing. */
  const [saving, setSaving] = React.useState<string | null>(null)
  /** What core confirmed, shown until the refresh brings the same value in. */
  const [saved, setSaved] = React.useState<string | null | undefined>(undefined)
  const [failed, setFailed] = React.useState(false)

  async function choose(next: string) {
    if (saving !== null) return
    setSaving(next)
    setFailed(false)
    const result = await saveDefaultEntity(next === NO_DEFAULT ? null : next)
    setSaving(null)
    if (result.status === "saved") {
      setSaved(result.value.entityId)
      onChanged()
    } else setFailed(true)
  }

  if (defaultEntityId === undefined)
    return (
      <ThingRow title="Default business">
        <span className="text-sm text-muted-foreground">Unavailable</span>
      </ThingRow>
    )

  const current = saved === undefined ? defaultEntityId : saved
  const shown = saving ?? current ?? NO_DEFAULT
  const nameOf = (id: string) =>
    id === NO_DEFAULT
      ? "None"
      : (entities.find((entity) => entity.id === id)?.name ?? "None")
  return (
    <div data-slot="default-entity">
      <ThingRow
        title={
          <span className="flex items-center gap-1">
            <span id={labelId}>Default business</span>
            <InfoTip label="About Default business">
              Used for accounts that belong to no business.
            </InfoTip>
          </span>
        }
      >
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
            className="min-h-11 max-w-44"
          >
            <SelectValue>{nameOf(shown)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_DEFAULT}>None</SelectItem>
            {entities.map((entity) => (
              <SelectItem key={entity.id} value={entity.id}>
                {entity.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </ThingRow>
      <p role="status" data-slot="default-entity-status" className="sr-only">
        {saving !== null
          ? "Saving default business…"
          : current === null
            ? "No default business"
            : `Default business: ${nameOf(current)}`}
      </p>
      {failed ? (
        <p
          role="alert"
          data-slot="default-entity-error"
          className="text-sm text-destructive"
        >
          {FIELD_MESSAGES.generic}
        </p>
      ) : null}
    </div>
  )
}

function Businesses({
  data,
  onEdit,
  onChanged,
}: {
  data: ProfilePageData
  /** `null` adds one. */
  onEdit: (entity: Entity | null) => void
  onChanged: () => void
}) {
  const rows = accountRows(data.accounts, data.assignments)
  const unassigned = rows.filter((row) => row.entityId === null)
  const { entities } = data
  return (
    <Group
      title="Businesses"
      tip="The tag starts every calendar invitation and title for that business."
      action={
        <Button
          variant="outline"
          className="min-h-11"
          onClick={() => onEdit(null)}
        >
          <Plus aria-hidden />
          Add business
        </Button>
      }
    >
      <p
        role="status"
        data-slot="entities-status"
        className={
          entities.length === 0 ? "text-sm text-muted-foreground" : "sr-only"
        }
      >
        {businessCount(entities.length)}
      </p>
      {entities.length === 0 ? null : (
        <ThingRows>
          <li>
            <DefaultBusiness data={data} onChanged={onChanged} />
          </li>
          {entities.map((entity) => (
            <li key={entity.id}>
              <ThingRow
                title={
                  <>
                    {entity.name}{" "}
                    <span className="font-mono text-sm text-muted-foreground">
                      [{entity.tag}]
                    </span>
                  </>
                }
                detail={
                  <AccountChips
                    rows={rows.filter((row) => row.entityId === entity.id)}
                  />
                }
              >
                <EditButton
                  label={`Edit ${entity.name}`}
                  onClick={() => onEdit(entity)}
                />
              </ThingRow>
            </li>
          ))}
        </ThingRows>
      )}
      {unassigned.length > 0 ? (
        <section
          aria-label="Accounts of no business"
          data-slot="unassigned"
          className="flex flex-col gap-2"
        >
          <h4 className="text-sm font-medium">Accounts of no business</h4>
          <AccountChips rows={unassigned} />
        </section>
      ) : null}
    </Group>
  )
}

function businessCount(count: number): string {
  if (count === 0) return "No businesses yet."
  return count === 1 ? "1 business" : `${count} businesses`
}

function DefaultBusiness({
  data,
  onChanged,
}: {
  data: ProfilePageData
  onChanged: () => void
}) {
  return (
    <DefaultEntityControl
      key={String(data.defaultEntityId)}
      entities={data.entities}
      defaultEntityId={data.defaultEntityId}
      onChanged={onChanged}
    />
  )
}

function CardRows({
  data,
  onEditProfile,
  onChanged,
}: {
  data: ProfilePageData
  onEditProfile: () => void
  onChanged: () => void
}) {
  const { profile, entities } = data
  const first = profile?.addresses[0]
  return (
    <>
      {profile === null ? <NoProfile /> : null}
      <ThingRows>
        <YouRows data={data} />
        {entities.length === 0 ? null : (
          <li>
            <DefaultBusiness data={data} onChanged={onChanged} />
          </li>
        )}
        {first === undefined ? null : (
          <li>
            <ThingRow title="Email">
              <span className={value}>
                {first.address}
                {profile !== null && profile.addresses.length > 1
                  ? ` and ${profile.addresses.length - 1} more`
                  : ""}
              </span>
            </ThingRow>
          </li>
        )}
      </ThingRows>
      <div className="flex flex-wrap items-center gap-2">
        <EditYou data={data} onEdit={onEditProfile} />
        <SignOut />
      </div>
      <OpenFull kind="you">Addresses and businesses</OpenFull>
    </>
  )
}

function NoProfile() {
  return (
    <p className="text-sm text-muted-foreground">
      Add your name and time zone.
    </p>
  )
}

function EditYou({
  data,
  onEdit,
}: {
  data: ProfilePageData
  onEdit: () => void
}) {
  return (
    <Button
      variant={data.profile ? "outline" : "default"}
      className="min-h-11"
      aria-label={data.profile ? "Edit you" : "Set up your profile"}
      onClick={onEdit}
    >
      <Pencil aria-hidden />
      {data.profile ? "Edit" : "Set up"}
    </Button>
  )
}

function ProfileCards({
  data,
  size,
  onChanged,
}: {
  data: ProfilePageData
  size: ThingSize
  onChanged: () => void
}) {
  const [youOpen, setYouOpen] = React.useState(false)
  const [address, setAddress] = React.useState<AddressTarget | null>(null)
  const [entity, setEntity] = React.useState<Entity | null | undefined>(
    undefined
  )
  const { profile } = data
  const editYou = () => setYouOpen(true)
  return (
    <>
      {size === "card" ? (
        <CardRows data={data} onEditProfile={editYou} onChanged={onChanged} />
      ) : (
        <div className="@container">
          <div className="grid items-start gap-8 @2xl:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-8">
              <Group
                title="You"
                action={<EditYou data={data} onEdit={editYou} />}
              >
                {profile === null ? <NoProfile /> : null}
                <ThingRows>
                  <YouRows data={data} />
                  <SendsFrom accounts={data.sendsFrom} />
                </ThingRows>
              </Group>
              {profile === null ? null : (
                <Addresses
                  profile={profile}
                  onAddress={setAddress}
                  onChanged={onChanged}
                />
              )}
              <div>
                <SignOut />
              </div>
            </div>
            <Businesses data={data} onEdit={setEntity} onChanged={onChanged} />
          </div>
        </div>
      )}
      <YouDialog
        open={youOpen}
        profile={profile}
        onClose={() => setYouOpen(false)}
        onSaved={onChanged}
      />
      {profile ? (
        <AddressDialog
          profile={profile}
          target={address}
          onClose={() => setAddress(null)}
          onSaved={onChanged}
        />
      ) : null}
      <EntityDialog
        entity={entity}
        rows={accountRows(data.accounts, data.assignments)}
        accountsAvailable={data.accounts !== null}
        entities={data.entities}
        onClose={() => setEntity(undefined)}
        onSaved={onChanged}
      />
    </>
  )
}

function ProfileBody({
  state,
  size = "full",
  onRetry,
  onChanged = () => undefined,
}: {
  state: ProfileState
  size?: ThingSize
  onRetry: () => void
  onChanged?: () => void
}) {
  if (state.status === "loading")
    return (
      <>
        <LoadingRows label="Loading your profile…" count={4} />
        <div>
          <SignOut />
        </div>
      </>
    )
  if (state.status === "unreachable")
    return (
      <>
        <LoadProblem
          message="Could not reach the data store."
          onRetry={onRetry}
        />
        <div>
          <SignOut />
        </div>
      </>
    )
  return <ProfileCards data={state.data} size={size} onChanged={onChanged} />
}

function ProfileView({ size = "full" }: { size?: ThingSize }) {
  const { state, retry, saved } = useProfilePage()
  return (
    <div className="flex flex-col gap-3">
      <ProfileBody
        state={state}
        size={size}
        onRetry={retry}
        onChanged={saved}
      />
    </div>
  )
}

export { ProfileBody, ProfileView }
export type { ProfileState }
