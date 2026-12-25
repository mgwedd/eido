"use client"

import { ArrowLeft } from "lucide-react"
import Link from "next/link"
import * as React from "react"

import type {
  AccessConfirm,
  GatePassSettings,
  GatePassView,
  InferenceVendor,
  PassManager,
} from "@eido/schemas"
import { PASS_MANAGER_NAMES, validatePassManager } from "@eido/schemas"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import { Field, FieldDescription, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { SECRET_INPUT, SavedAs } from "@/components/secret-input"
import { VENDOR_LABELS } from "@/lib/admin/inference"
import {
  closeSetting,
  outcomeMessage,
  type ToolLimitOutcome,
} from "@/lib/ask-settings"
import { changeStrength } from "@/lib/narrow"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import type { ViewLoad } from "@/lib/owner-settings"
import {
  checkLine,
  checkPass,
  cleanToken,
  commandProblem,
  draftChanged,
  draftFromSettings,
  expiryNote,
  firstManager,
  isToken,
  keepToken,
  keysFromDraft,
  listPassItems,
  loadPass,
  managerOf,
  MANAGERS,
  PASS_VENDORS,
  signPass,
  type PassCheckResult,
  type PassDraft,
  type PassItem,
} from "@/lib/password-manager"

/** What a button last came to, under the card it is in. */
export type Notice = { role: "status" | "alert"; text: string }

function NoticeLine({ notice }: { notice: Notice | null }) {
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
 * The access token's card. The token lives only in the uncontrolled password input and is read
 * at send time; the field is emptied after every attempt that reached the passkey.
 */
function TokenCard({
  manager,
  tokenSet,
  expiresOn: signedExpiry,
  now,
  busy,
  notice,
  onSave,
  onRemove,
}: {
  manager: PassManager
  tokenSet: boolean
  expiresOn: string | undefined
  now: number
  busy: boolean
  notice: Notice | null
  onSave: (read: () => string, expiresOn: string) => Promise<void>
  onRemove: () => void
}) {
  const id = React.useId()
  const input = React.useRef<HTMLInputElement>(null)
  const [expiresOn, setExpiresOn] = React.useState("")
  const [problem, setProblem] = React.useState<string | null>(null)
  const read = React.useCallback(() => input.current?.value ?? "", [])
  const words = MANAGERS[manager]
  const expiry = expiryNote(manager, signedExpiry, now)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    if (!isToken(manager, cleanToken(read()))) {
      setProblem(
        `That is not a ${words.name} access token. It starts with ${words.tokenStart}`
      )
      return
    }
    if (words.expiryNeeded && expiresOn === "") {
      setProblem(`Give the expiry date you chose in ${words.name}.`)
      return
    }
    setProblem(null)
    try {
      await onSave(read, expiresOn)
    } finally {
      if (input.current) input.current.value = ""
    }
  }

  return (
    <Card role="group" aria-labelledby={`${id}-title`}>
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <h2 id={`${id}-title`} className="text-base font-semibold">
          Access token
        </h2>
        <Badge variant={tokenSet ? "secondary" : "outline"}>
          {tokenSet ? "Stored" : "None"}
        </Badge>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => void submit(event)}
        >
          <p className="text-sm text-muted-foreground">
            {words.tokenHelp} The token is kept in the gate&apos;s vault and
            never shown again.
          </p>
          {tokenSet ? (
            <p
              className={
                expiry.urgent
                  ? "text-sm text-destructive"
                  : "text-sm text-muted-foreground"
              }
            >
              {expiry.text}
            </p>
          ) : null}
          <Field data-invalid={problem !== null || undefined}>
            <SavedAs name={`eido ${words.name} token`} />
            <FieldLabel htmlFor={`${id}-token`}>
              {tokenSet ? "New access token" : "Access token"}
            </FieldLabel>
            <Input
              ref={input}
              id={`${id}-token`}
              {...SECRET_INPUT}
              disabled={busy}
              aria-invalid={problem !== null || undefined}
            />
            <FieldDescription>Cleared once signed.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-expiry`}>Expires on</FieldLabel>
            <Input
              id={`${id}-expiry`}
              type="date"
              value={expiresOn}
              disabled={busy}
              onChange={(event) => setExpiresOn(event.target.value)}
            />
            {words.expiryNeeded ? null : (
              <FieldDescription>
                Leave it empty if the token has no expiry.
              </FieldDescription>
            )}
          </Field>
          <div className="flex flex-wrap gap-2">
            <ConfirmButton
              type="submit"
              strength="passkey"
              action="Save token"
              disabled={busy}
              className="min-h-11"
            />
            {tokenSet ? (
              <ConfirmButton
                type="button"
                strength="tap"
                action="Remove the token"
                variant="outline"
                disabled={busy}
                className="min-h-11"
                onConfirm={onRemove}
              />
            ) : null}
          </div>
          <NoticeLine
            notice={
              problem === null ? notice : { role: "alert", text: problem }
            }
          />
        </form>
      </CardContent>
    </Card>
  )
}

const itemKey = (item: { shareId: string; itemId: string }) =>
  `${item.shareId}/${item.itemId}`

function VendorRow({
  manager,
  vendor,
  picked,
  items,
  busy,
  onPick,
}: {
  manager: PassManager
  vendor: InferenceVendor
  picked: PassDraft[InferenceVendor]
  items: readonly PassItem[]
  busy: boolean
  onPick: (vendor: InferenceVendor, next: PassDraft[InferenceVendor]) => void
}) {
  const name = VENDOR_LABELS[vendor]
  const fieldId = React.useId()
  const listed = items.some(
    (item) => picked !== undefined && itemKey(item) === itemKey(picked)
  )
  return (
    <li className="flex flex-col gap-2 py-3">
      <span className="text-sm font-medium">{name}</span>
      <NativeSelect
        aria-label={`Item with the ${name} key`}
        value={picked === undefined ? "" : itemKey(picked)}
        disabled={busy}
        className="w-full [&_select]:min-h-11"
        onChange={(event) => {
          const item = items.find((i) => itemKey(i) === event.target.value)
          onPick(
            vendor,
            item === undefined
              ? undefined
              : {
                  shareId: item.shareId,
                  itemId: item.itemId,
                  title: item.title,
                  field: item.field,
                }
          )
        }}
      >
        <NativeSelectOption value="">
          {`Not from ${MANAGERS[manager].name}`}
        </NativeSelectOption>
        {picked !== undefined && !listed ? (
          <NativeSelectOption value={itemKey(picked)}>
            {picked.title}
          </NativeSelectOption>
        ) : null}
        {items.map((item) => (
          <NativeSelectOption key={itemKey(item)} value={itemKey(item)}>
            {`${item.title} (${item.vault})`}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {picked === undefined || !MANAGERS[manager].fields ? null : (
        <Field>
          <FieldLabel htmlFor={fieldId}>Field with the {name} key</FieldLabel>
          <Input
            id={fieldId}
            value={picked.field}
            maxLength={100}
            disabled={busy}
            onChange={(event) =>
              onPick(vendor, { ...picked, field: event.target.value })
            }
          />
        </Field>
      )}
    </li>
  )
}

/** Which manager eido reads. Picking one signs nothing: saving its token does. */
function ManagerCard({
  view,
  manager,
  busy,
  onChoose,
}: {
  view: GatePassView
  manager: PassManager | null
  busy: boolean
  onChoose: (manager: PassManager | null) => void
}) {
  const id = React.useId()
  const signed = managerOf(view.settings)
  const problem =
    manager === null
      ? undefined
      : commandProblem(manager, view.commands[manager])
  return (
    <Card>
      <CardContent className="flex flex-col gap-4">
        <Field>
          <FieldLabel htmlFor={id}>Your password manager</FieldLabel>
          <NativeSelect
            id={id}
            value={manager ?? ""}
            disabled={busy}
            className="w-full [&_select]:min-h-11"
            onChange={(event) => {
              const picked = validatePassManager(event.target.value)
              onChoose(picked.ok ? picked.value : null)
            }}
          >
            <NativeSelectOption value="">Choose one</NativeSelectOption>
            {PASS_MANAGER_NAMES.map((name) => (
              <NativeSelectOption key={name} value={name}>
                {MANAGERS[name].name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldDescription>
            Apple Passwords and browsers like Chrome, Safari, Firefox and Brave
            have no way to give eido one key and nothing else. They can still
            keep your eido recovery key.
          </FieldDescription>
        </Field>
        {problem === undefined ? null : (
          <p role="alert" className="text-sm text-destructive">
            {problem}
          </p>
        )}
        {manager !== null && manager !== signed && view.tokenSet ? (
          <p role="status" className="text-sm">
            eido reads {MANAGERS[signed].name} now. Saving a{" "}
            {MANAGERS[manager].name} token deletes the {MANAGERS[signed].name}{" "}
            token from eido and clears the items you picked there. Until you
            pick new ones, eido uses any model key you typed in before.
          </p>
        ) : null}
      </CardContent>
    </Card>
  )
}

/** The page body for a given load, picks and notices; no fetching here. */
function PasswordManagerScreen({
  load,
  manager,
  now,
  draft,
  items,
  busy,
  tokenNotice,
  keysNotice,
  results,
  onManager,
  onSaveToken,
  keysStrength,
  onRemoveToken,
  onChoose,
  onPick,
  onSaveKeys,
  onCheck,
  onRetry,
}: {
  load: ViewLoad<GatePassView> | { status: "loading" }
  /** The manager on screen, which is not signed until its token is saved. */
  manager: PassManager | null
  now: number
  draft: PassDraft
  items: readonly PassItem[] | null
  busy: boolean
  tokenNotice: Notice | null
  keysNotice: Notice | null
  results: readonly PassCheckResult[] | null
  onManager: (manager: PassManager | null) => void
  onSaveToken: (read: () => string, expiresOn: string) => Promise<void>
  /** How the picks as they are now would be confirmed. */
  keysStrength: AccessConfirm
  onRemoveToken: () => void
  onChoose: () => void
  onPick: (vendor: InferenceVendor, next: PassDraft[InferenceVendor]) => void
  onSaveKeys: () => void
  onCheck: () => void
  onRetry: () => void
}) {
  const keysId = React.useId()
  if (load.status === "loading" || load.status === "expired")
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading the password manager…
      </p>
    )
  if (load.status !== "ready")
    return (
      <div className="flex flex-col gap-3">
        <p role="alert" className="text-sm text-destructive">
          {load.status === "unreachable"
            ? "The gate did not answer. Check that Tailscale is connected."
            : "The password manager settings could not be read."}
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
  const changed = draftChanged(view.settings, draft)
  const incomplete = keysFromDraft(draft).some((key) => key.field === "")
  // The token, the items and the test are the signed manager's; another on screen has none yet.
  const inUse = manager === managerOf(view.settings)
  const canRead =
    manager !== null &&
    inUse &&
    view.commands[manager] === "ready" &&
    view.tokenSet
  return (
    <>
      <p className="text-sm text-muted-foreground">
        eido can read a model vendor&apos;s API key from your password manager
        each time it calls that vendor, instead of keeping a copy. Only the gate
        sees the key; Claude never does, and eido never reads a website login.
        Adding or changing a key takes your passkey.
      </p>
      {view.verified ? null : (
        <p role="alert" className="text-sm text-destructive">
          The stored settings could not be verified, so nothing is read from
          your password manager. Sign them again.
        </p>
      )}
      <ManagerCard
        view={view}
        manager={manager}
        busy={busy}
        onChoose={onManager}
      />
      {manager === null ? null : (
        <TokenCard
          key={manager}
          manager={manager}
          tokenSet={inUse && view.tokenSet}
          expiresOn={view.settings.tokenExpiresOn}
          now={now}
          busy={busy}
          notice={tokenNotice}
          onSave={onSaveToken}
          onRemove={onRemoveToken}
        />
      )}
      {manager === null || !inUse ? null : (
        <Card role="group" aria-labelledby={keysId}>
          <CardHeader>
            <h2 id={keysId} className="text-base font-semibold">
              Model API keys
            </h2>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">
              A vendor read from {MANAGERS[manager].name} never uses the key
              typed into eido. If {MANAGERS[manager].name} cannot be read, the
              request runs on this Mac&apos;s own model.
            </p>
            <Button
              variant="outline"
              disabled={busy || !canRead}
              className="min-h-11 self-start"
              onClick={onChoose}
            >
              {items === null
                ? `Choose from ${MANAGERS[manager].name}`
                : "Reload the list"}
            </Button>
            {items?.length === 0 ? (
              <p role="status" className="text-sm text-muted-foreground">
                {MANAGERS[manager].empty}
              </p>
            ) : null}
            <ul className="flex flex-col divide-y divide-border">
              {PASS_VENDORS.map((vendor) => (
                <VendorRow
                  key={vendor}
                  manager={manager}
                  vendor={vendor}
                  picked={draft[vendor]}
                  items={items ?? []}
                  busy={busy}
                  onPick={onPick}
                />
              ))}
            </ul>
            <div className="flex flex-wrap gap-2">
              <ConfirmButton
                strength={keysStrength}
                action="Save"
                disabled={busy || !changed || incomplete}
                className="min-h-11"
                onConfirm={onSaveKeys}
              />
              <Button
                variant="outline"
                disabled={
                  busy || changed || !canRead || view.settings.keys.length === 0
                }
                className="min-h-11"
                onClick={onCheck}
              >
                Test
              </Button>
            </div>
            <NoticeLine notice={keysNotice} />
            {results === null ? null : (
              <ul role="status" className="flex flex-col gap-1 text-sm">
                {results.map((result) => (
                  <li
                    key={result.vendor}
                    className={
                      result.status === "ok"
                        ? "text-muted-foreground"
                        : "text-destructive"
                    }
                  >
                    {checkLine(manager, result)}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}
    </>
  )
}

/** Loads the view, keeps the owner's picks, and signs each change. */
function usePasswordManager() {
  const [load, setLoad] = React.useState<
    ViewLoad<GatePassView> | { status: "loading" }
  >({ status: "loading" })
  const [now] = React.useState(() => Date.now())
  const [manager, setManager] = React.useState<PassManager | null>(null)
  const signed = React.useRef<string | null>(null)
  const [draft, setDraft] = React.useState<PassDraft>({})
  const [items, setItems] = React.useState<readonly PassItem[] | null>(null)
  const [results, setResults] = React.useState<
    readonly PassCheckResult[] | null
  >(null)
  const [busy, setBusy] = React.useState(false)
  const [tokenNotice, setTokenNotice] = React.useState<Notice | null>(null)
  const [keysNotice, setKeysNotice] = React.useState<Notice | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  /** The gate said the picks open something after all, so they take the passkey. */
  const [opened, setOpened] = React.useState(false)

  React.useEffect(() => {
    const controller = new AbortController()
    void loadPass(controller.signal)
      .then((next) => {
        if (next.status === "expired") {
          window.location.replace(expiredUnlockUrl(window.location.pathname))
          return
        }
        if (next.status === "ready") {
          const now = JSON.stringify(next.view.settings)
          // The picks stay after a change that was not signed, and go with the settings they were for.
          if (now !== signed.current)
            setDraft(draftFromSettings(next.view.settings))
          signed.current = now
          setManager((shown) => shown ?? firstManager(next.view))
        }
        setLoad(next)
      })
      .catch(() => {
        // Aborted on unmount; nothing to show.
      })
    return () => controller.abort()
  }, [attempt])

  async function save(
    run: () => Promise<ToolLimitOutcome>,
    show: (notice: Notice | null) => void,
    waiting = "Signing…"
  ) {
    setBusy(true)
    setTokenNotice(null)
    setKeysNotice(null)
    setResults(null)
    show({ role: "status", text: waiting })
    const outcome = await run()
    show(outcomeMessage(outcome))
    setBusy(false)
    if (outcome.status === "opens") setOpened(true)
    // A refusal can come after the change was stored, when the vault did not answer.
    if (outcome.status !== "cancelled") setAttempt((n) => n + 1)
  }

  /** Runs a read that may ask for the passkey, and shows why when it did not work. */
  async function read<T>(
    work: () => Promise<
      { status: "ok"; value: T } | { status: "failed"; message: string }
    >,
    done: (value: T) => void
  ) {
    setBusy(true)
    setResults(null)
    setKeysNotice({ role: "status", text: "Asking your password manager…" })
    const outcome = await work()
    setBusy(false)
    setKeysNotice(
      outcome.status === "ok" ? null : { role: "alert", text: outcome.message }
    )
    if (outcome.status === "ok") done(outcome.value)
  }

  const settings: GatePassSettings =
    load.status === "ready" ? load.view.settings : { token: "keep", keys: [] }
  const next = keepToken(settings, draft)
  const keysStrength = opened
    ? "passkey"
    : changeStrength("proton-pass", settings, next)
  return {
    load,
    manager,
    now,
    draft,
    items,
    busy,
    tokenNotice,
    keysNotice,
    results,
    onManager: (next: PassManager | null) => {
      setManager(next)
      setItems(null)
      setResults(null)
      setTokenNotice(null)
      setKeysNotice(null)
    },
    onSaveToken: async (readToken: () => string, expiresOn: string) => {
      if (manager === null) return
      // Another token can see other items.
      setItems(null)
      await save(
        () =>
          signPass(
            {
              manager,
              token: "set",
              ...(expiresOn === "" ? {} : { tokenExpiresOn: expiresOn }),
              // Another manager's items mean nothing to this one.
              keys: manager === managerOf(settings) ? settings.keys : [],
            },
            readToken
          ),
        setTokenNotice
      )
    },
    onRemoveToken: () => {
      setItems(null)
      void save(
        () =>
          closeSetting("proton-pass", {
            manager: managerOf(settings),
            token: "remove",
            keys: [],
          }),
        setTokenNotice,
        "Removing…"
      )
    },
    onChoose: () =>
      void read(listPassItems, (listed) => setItems(listed.items)),
    onPick: (vendor: InferenceVendor, next: PassDraft[InferenceVendor]) => {
      setKeysNotice(null)
      setResults(null)
      setOpened(false)
      setDraft((current) => ({ ...current, [vendor]: next }))
    },
    keysStrength,
    onSaveKeys: () =>
      void (keysStrength === "tap"
        ? save(
            () => closeSetting("proton-pass", next),
            setKeysNotice,
            "Saving…"
          )
        : save(() => signPass(next), setKeysNotice)),
    onCheck: () =>
      void read(checkPass, (checked) => setResults(checked.results)),
    onRetry: () => {
      setLoad({ status: "loading" })
      setAttempt((n) => n + 1)
    },
  }
}

function PasswordManagerView() {
  const state = usePasswordManager()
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
        <h1 className="text-xl font-semibold tracking-tight">
          Password manager
        </h1>
      </header>
      <div className="flex max-w-2xl flex-col gap-4">
        <PasswordManagerScreen {...state} />
      </div>
    </>
  )
}

export { PasswordManagerScreen, PasswordManagerView }
