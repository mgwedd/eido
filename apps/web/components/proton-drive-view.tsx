"use client"

import { ChevronRight, File, Folder } from "lucide-react"
import * as React from "react"

import type {
  GateProtonDriveListing,
  GateProtonDriveView,
  ProtonDriveFolder,
} from "@eido/schemas"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { CardContent, CardHeader } from "@eido/ui/components/card"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { Field, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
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
import { useUnsavedForm } from "@/components/things/context"
import { ProblemLine } from "@/components/trace-lines"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import {
  closeSetting,
  outcomeMessage,
  type ToolLimitOutcome,
} from "@/lib/ask-settings"
import { settingHash } from "@/lib/narrow"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { connectionsChanged } from "@/lib/connections"
import type { ViewLoad } from "@/lib/owner-settings"
import {
  folderId,
  listingLine,
  loadDrive,
  lookInFolder,
  MAX_FOLDERS,
  parseLink,
  signDrive,
  treeOf,
  type DriveTree,
} from "@/lib/proton-drive"

/** shadcn's File Tree: a folder is a Collapsible, a file a row. Names are the folder's own text. */
function FileTree({ tree }: { tree: DriveTree }) {
  return (
    <div className="flex flex-col">
      {tree.folders.map((folder) => (
        <Collapsible key={folder.name}>
          <CollapsibleTrigger
            render={
              <Button
                variant="ghost"
                className="group/folder min-h-11 w-full justify-start"
              />
            }
          >
            <ChevronRight
              aria-hidden
              className="transition-transform group-data-panel-open/folder:rotate-90"
            />
            <Folder aria-hidden />
            <span className="truncate">{folder.name}</span>
          </CollapsibleTrigger>
          <CollapsibleContent className="ml-4">
            <FileTree tree={folder.tree} />
          </CollapsibleContent>
        </Collapsible>
      ))}
      {tree.files.map((file) => (
        <div
          key={file.id}
          className="flex min-h-9 items-center gap-2 px-3 text-sm"
        >
          <File aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{file.name}</span>
        </div>
      ))}
    </div>
  )
}

function FolderCard({
  folder,
  locked,
  busy,
  notice,
  listing,
  onLook,
  onRemove,
}: {
  folder: ProtonDriveFolder
  /** The vault does not hold this folder's link, so it cannot be read. */
  locked: boolean
  busy: boolean
  notice: Notice | null
  listing: GateProtonDriveListing | null
  onLook: () => void
  onRemove: () => void
}) {
  const id = React.useId()
  return (
    <Card role="group" aria-labelledby={id}>
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <h3 id={id} className="min-w-0 truncate text-base font-semibold">
          {folder.name}
        </h3>
        {locked ? <Badge variant="outline">No link</Badge> : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {locked ? (
          <ProblemLine>
            eido has no link to this folder. Remove it and add it again.
          </ProblemLine>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={busy || locked}
            className="min-h-11"
            onClick={onLook}
          >
            Show what eido sees
          </Button>
          <ConfirmButton
            strength="tap"
            action="Remove"
            variant="outline"
            disabled={busy}
            className="min-h-11"
            onConfirm={onRemove}
          />
        </div>
        <NoticeLine notice={notice} />
        {listing === null ? null : (
          <div className="flex flex-col gap-2">
            <p role="status" className="text-sm text-muted-foreground">
              {listingLine(listing)}
            </p>
            <FileTree tree={treeOf(listing.files)} />
          </div>
        )}
      </CardContent>
    </Card>
  )
}

type NewFolder = { name: string; token: string }

/**
 * The form for a new folder. The link and its password live only in uncontrolled password inputs,
 * are read at send time, and are emptied after every attempt that reached the passkey.
 */
function AddFolder({
  busy,
  notice,
  onAdd,
}: {
  busy: boolean
  notice: Notice | null
  onAdd: (
    folder: NewFolder,
    read: () => { key: string; password?: string }
  ) => Promise<void>
}) {
  const id = React.useId()
  const link = React.useRef<HTMLInputElement>(null)
  const password = React.useRef<HTMLInputElement>(null)
  const [name, setName] = React.useState("")
  const [problem, setProblem] = React.useState<string | null>(null)
  const unsaved = useUnsavedForm()

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    const parsed = parseLink(link.current?.value ?? "")
    const named = name.trim()
    if (named === "") {
      setProblem("Give the folder a name.")
      return
    }
    if (parsed === undefined) {
      setProblem(
        "That is not a Proton Drive share link. Copy the whole link, with the part after the #."
      )
      return
    }
    setProblem(null)
    try {
      await onAdd({ name: named, token: parsed.token }, () => {
        const own = password.current?.value ?? ""
        return { key: parsed.key, ...(own === "" ? {} : { password: own }) }
      })
      setName("")
    } finally {
      if (link.current) link.current.value = ""
      if (password.current) password.current.value = ""
      unsaved.clear()
    }
  }

  const secret = { ...SECRET_INPUT, disabled: busy }
  return (
    <Card role="group" aria-labelledby={`${id}-title`}>
      <CardHeader>
        <h3 id={`${id}-title`} className="text-base font-semibold">
          Add a folder
        </h3>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-col gap-4"
          onChange={unsaved.onChange}
          onSubmit={(event) => void submit(event)}
        >
          <Field>
            <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
            <Input
              id={`${id}-name`}
              value={name}
              maxLength={100}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <Field data-invalid={problem !== null || undefined}>
            <SavedAs name="eido Proton Drive link" />
            <div className="flex items-center gap-1">
              <FieldLabel htmlFor={`${id}-link`}>View-only link</FieldLabel>
              <InfoTip label="How to get a view-only link">
                In Proton Drive, share the folder with a link that only lets
                people view; one that lets them edit is refused. The link stays
                on your Mac and is not shown again.
              </InfoTip>
            </div>
            <Input ref={link} id={`${id}-link`} {...secret} />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-password`}>
              Password on the link, if it has one
            </FieldLabel>
            <Input ref={password} id={`${id}-password`} {...secret} />
          </Field>
          <p className="text-sm text-muted-foreground">
            Its files join what eido searches on this Mac.
          </p>
          <ConfirmButton
            type="submit"
            strength="passkey"
            action="Add"
            disabled={busy}
            className="min-h-11 self-start"
          />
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

type DriveLoad = ViewLoad<GateProtonDriveView> | { status: "loading" }

/** Loads the view, signs each change and looks into folders. */
function useProtonDrive() {
  const [load, setLoad] = React.useState<DriveLoad>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  const [busy, setBusy] = React.useState(false)
  /** What the last action came to, and the card it belongs under: a folder's id, or "add". */
  const [notice, setNotice] = React.useState<(Notice & { at: string }) | null>(
    null
  )
  const [look, setLook] = React.useState<{
    folder: string
    listing: GateProtonDriveListing
  } | null>(null)

  React.useEffect(() => {
    const controller = new AbortController()
    void loadDrive(controller.signal)
      .then((next) => {
        if (next.status === "expired") {
          window.location.replace(
            expiredUnlockUrl(window.location.pathname + window.location.search)
          )
          return
        }
        setLoad(keepShown<DriveLoad>(next))
      })
      .catch(() => {
        // Aborted on unmount; nothing to show.
      })
    return () => controller.abort()
  }, [attempt])
  // The passkey sheet gives the focus back as it closes, mid-change.
  useRefreshOnReturn(() => setAttempt((n) => n + 1), { paused: busy })

  const folders = load.status === "ready" ? load.view.settings.folders : []

  async function save(
    at: string,
    waiting: string,
    run: () => Promise<ToolLimitOutcome>
  ) {
    setBusy(true)
    setLook(null)
    setNotice({ at, role: "status", text: waiting })
    const outcome = await run()
    const done = outcome.status === "saved" || outcome.status === "closed"
    // A removed folder's card is gone, so its line is shown under the form.
    setNotice({ at: done ? "add" : at, ...outcomeMessage(outcome) })
    setBusy(false)
    if (done) connectionsChanged()
    // The folders in force are not the ones shown.
    if (done || outcome.status === "stale" || outcome.status === "late")
      setAttempt((n) => n + 1)
  }

  return {
    load,
    folders,
    busy,
    look,
    noticeAt: (at: string) => (notice?.at === at ? notice : null),
    onAdd: (
      folder: NewFolder,
      read: () => { key: string; password?: string }
    ) => {
      const id = folderId(folder.name, folders)
      return save("add", "Signing…", async () =>
        signDrive(
          { folders: [...folders, { id, ...folder }] },
          await settingHash({ folders }),
          () => [{ id, ...read() }]
        )
      )
    },
    onRemove: (id: string) =>
      void save(id, "Removing…", async () =>
        closeSetting(
          "proton-drive",
          { folders: folders.filter((folder) => folder.id !== id) },
          await settingHash({ folders })
        )
      ),
    onLook: async (id: string) => {
      setBusy(true)
      setLook(null)
      setNotice({ at: id, role: "status", text: "Asking Proton Drive…" })
      const outcome = await lookInFolder(id)
      setNotice(
        outcome.status === "ok"
          ? null
          : { at: id, role: "alert", text: outcome.message }
      )
      if (outcome.status === "ok")
        setLook({ folder: id, listing: outcome.value })
      setBusy(false)
    },
    onRetry: () => {
      setLoad({ status: "loading" })
      setAttempt((n) => n + 1)
    },
  }
}

function ProtonDriveScreen(state: ReturnType<typeof useProtonDrive>) {
  const { load, folders, busy, look } = state
  if (load.status === "loading" || load.status === "expired")
    return <LoadingRows label="Loading Proton Drive…" count={2} />
  if (load.status !== "ready")
    return (
      <ReadProblem
        text={
          load.status === "unreachable"
            ? UNREACHABLE
            : "Proton Drive could not be read."
        }
        onRetry={state.onRetry}
      />
    )
  return (
    <>
      {load.view.verified ? null : (
        <ProblemLine>
          These folders could not be checked, so nothing is read from Proton
          Drive. Add them again.
        </ProblemLine>
      )}
      {folders.map((folder) => (
        <FolderCard
          key={folder.id}
          folder={folder}
          locked={load.view.locked.includes(folder.id)}
          busy={busy}
          notice={state.noticeAt(folder.id)}
          listing={look?.folder === folder.id ? look.listing : null}
          onLook={() => void state.onLook(folder.id)}
          onRemove={() => state.onRemove(folder.id)}
        />
      ))}
      {folders.length >= MAX_FOLDERS ? (
        <p className="text-sm text-muted-foreground">
          eido takes {MAX_FOLDERS} folders. Remove one to add another.
        </p>
      ) : (
        <AddFolder
          busy={busy}
          notice={state.noticeAt("add")}
          onAdd={state.onAdd}
        />
      )}
    </>
  )
}

function ProtonDriveView() {
  const state = useProtonDrive()
  return (
    <div className="flex max-w-2xl flex-col gap-4">
      <ProtonDriveScreen {...state} />
    </div>
  )
}

export { ProtonDriveView }
