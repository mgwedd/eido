"use client"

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
import { CardContent, CardHeader } from "@eido/ui/components/card"
import { Field, FieldDescription, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import { ReadProblem } from "@/components/day-section"
import { FlatCard as Card } from "@/components/flat-card"
import { InfoTip } from "@/components/info-tip"
import { SECRET_INPUT, SavedAs } from "@/components/secret-input"
import {
  LoadingRows,
  NoticeLine,
  UNREACHABLE,
  type Notice,
} from "@/components/settings-parts"
import { useUnsavedForm, useUnsavedWork } from "@/components/things/context"
import { ProblemLine } from "@/components/trace-lines"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { VENDOR_LABELS } from "@/lib/admin/inference"
import {
  closeSetting,
  outcomeMessage,
  type ToolLimitOutcome,
} from "@/lib/ask-settings"
import { changeStrength, settingHash } from "@/lib/narrow"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { connectionsChanged } from "@/lib/connections"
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
  const unsaved = useUnsavedForm()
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
      unsaved.clear()
    }
  }

  return (
    <Card role="group" aria-labelledby={`${id}-title`}>
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <h3 id={`${id}-title`} className="text-base font-semibold">
          Access token
        </h3>
        {tokenSet ? null : <Badge variant="outline">None</Badge>}
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-col gap-4"
          onChange={unsaved.onChange}
          onSubmit={(event) => void submit(event)}
        >
          {tokenSet ? (
            expiry.urgent ? (
              <ProblemLine role={undefined}>{expiry.text}</ProblemLine>
            ) : (
              <p className="text-sm text-muted-foreground">{expiry.text}</p>
            )
          ) : null}
          <Field data-invalid={problem !== null || undefined}>
            <SavedAs name={`eido ${words.name} token`} />
            <div className="flex items-center gap-1">
              <FieldLabel htmlFor={`${id}-token`}>
                {tokenSet ? "New access token" : "Access token"}
              </FieldLabel>
              <InfoTip label="How to make an access token">
                {words.tokenHelp}
              </InfoTip>
            </div>
            <Input
              ref={input}
              id={`${id}-token`}
              {...SECRET_INPUT}
              disabled={busy}
              aria-invalid={problem !== null || undefined}
              aria-describedby={`${id}-reach`}
            />
            <FieldDescription id={`${id}-reach`}>
              Give it one vault with only your model API keys. It stays on your
              Mac.
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-expiry`}>
              {words.expiryNeeded ? "Expires on" : "Expires on, if it does"}
            </FieldLabel>
            <Input
              id={`${id}-expiry`}
              type="date"
              value={expiresOn}
              disabled={busy}
              onChange={(event) => setExpiresOn(event.target.value)}
            />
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
          <div className="flex items-center gap-1">
            <FieldLabel htmlFor={id}>Your password manager</FieldLabel>
            <InfoTip label="Why yours may not be listed">
              Apple Passwords and browsers cannot give eido one key and nothing
              else. They can still keep your eido recovery key.
            </InfoTip>
          </div>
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
        </Field>
        {problem === undefined ? null : <ProblemLine>{problem}</ProblemLine>}
        {manager !== null && manager !== signed && view.tokenSet ? (
          <p role="status" className="text-sm">
            Saving a {MANAGERS[manager].name} token deletes the{" "}
            {MANAGERS[signed].name} token from eido and the items you picked
            there. Until you pick new ones, eido uses any model key you typed in
            before.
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
    return <LoadingRows label="Loading the password manager…" count={3} />
  if (load.status !== "ready")
    return (
      <ReadProblem
        text={
          load.status === "unreachable"
            ? UNREACHABLE
            : "The password manager could not be read."
        }
        onRetry={onRetry}
      />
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
      {view.verified ? null : (
        <ProblemLine>
          These settings could not be checked, so nothing is read from your
          password manager. Save them again.
        </ProblemLine>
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
          <CardHeader className="flex flex-row items-center gap-1">
            <h3 id={keysId} className="text-base font-semibold">
              Model API keys
            </h3>
            <InfoTip label="How these keys are used">
              {`A key chosen here replaces the one typed into eido, and Claude never sees it. If ${MANAGERS[manager].name} cannot be read, the request runs on this Mac’s own model.`}
            </InfoTip>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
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
                  <li key={result.vendor} className="text-muted-foreground">
                    {result.status === "ok" ? (
                      checkLine(manager, result)
                    ) : (
                      <ProblemLine role={undefined}>
                        {checkLine(manager, result)}
                      </ProblemLine>
                    )}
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

type PassLoad = ViewLoad<GatePassView> | { status: "loading" }

/** Loads the view, keeps the owner's picks, and signs each change. */
function usePasswordManager() {
  const [load, setLoad] = React.useState<PassLoad>({ status: "loading" })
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
          window.location.replace(
            expiredUnlockUrl(window.location.pathname + window.location.search)
          )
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
        setLoad(keepShown<PassLoad>(next))
      })
      .catch(() => {
        // Aborted on unmount; nothing to show.
      })
    return () => controller.abort()
  }, [attempt])
  // The passkey sheet gives the focus back as it closes, mid-change.
  useRefreshOnReturn(() => setAttempt((n) => n + 1), { paused: busy })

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
    if (outcome.status !== "cancelled") {
      setAttempt((n) => n + 1)
      connectionsChanged()
    }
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
  useUnsavedWork(load.status === "ready" && draftChanged(settings, draft))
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
        async () =>
          signPass(
            {
              manager,
              token: "set",
              ...(expiresOn === "" ? {} : { tokenExpiresOn: expiresOn }),
              // Another manager's items mean nothing to this one.
              keys: manager === managerOf(settings) ? settings.keys : [],
            },
            await settingHash(settings),
            readToken
          ),
        setTokenNotice
      )
    },
    onRemoveToken: () => {
      setItems(null)
      void save(
        async () =>
          closeSetting(
            "proton-pass",
            { manager: managerOf(settings), token: "remove", keys: [] },
            await settingHash(settings)
          ),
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
            async () =>
              closeSetting("proton-pass", next, await settingHash(settings)),
            setKeysNotice,
            "Saving…"
          )
        : save(
            async () => signPass(next, await settingHash(settings)),
            setKeysNotice
          )),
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
    <div className="flex max-w-2xl flex-col gap-4">
      <PasswordManagerScreen {...state} />
    </div>
  )
}

export { PasswordManagerScreen, PasswordManagerView }
