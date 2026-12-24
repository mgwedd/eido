"use client"

import { ArrowLeft, ChevronRight, File, Folder } from "lucide-react"
import Link from "next/link"
import * as React from "react"

import type {
  GateProtonDriveListing,
  GateProtonDriveView,
  ProtonDriveFolder,
} from "@eido/schemas"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { Field, FieldDescription, FieldLabel } from "@eido/ui/components/field"
import { Input } from "@eido/ui/components/input"
import { ConfirmButton } from "@/components/confirm/confirm-button"
import {
  closeSetting,
  outcomeMessage,
  type ToolLimitOutcome,
} from "@/lib/ask-settings"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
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

type Notice = { role: "status" | "alert"; text: string }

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
        <h2 id={id} className="min-w-0 truncate text-base font-semibold">
          {folder.name}
        </h2>
        <Badge variant={locked ? "outline" : "secondary"}>
          {locked ? "No link" : "Signed"}
        </Badge>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {locked ? (
          <p role="alert" className="text-sm text-destructive">
            The gate does not hold this folder&apos;s link. Remove the folder
            and add it again.
          </p>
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
    }
  }

  const secret = {
    type: "password",
    autoComplete: "off",
    autoCorrect: "off",
    autoCapitalize: "off",
    spellCheck: false,
    "data-1p-ignore": true,
    "data-lpignore": "true",
    disabled: busy,
  } as const
  return (
    <Card role="group" aria-labelledby={`${id}-title`}>
      <CardHeader>
        <h2 id={`${id}-title`} className="text-base font-semibold">
          Add a folder
        </h2>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => void submit(event)}
        >
          <p className="text-sm text-muted-foreground">
            In Proton Drive, share the folder with a link that lets people view
            only, then paste the link here. The gate refuses a link that lets
            people edit.
          </p>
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
            <FieldLabel htmlFor={`${id}-link`}>Share link</FieldLabel>
            <Input ref={link} id={`${id}-link`} {...secret} />
            <FieldDescription>
              Kept in the gate&apos;s vault and never shown again.
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-password`}>
              Password on the link, if it has one
            </FieldLabel>
            <Input ref={password} id={`${id}-password`} {...secret} />
          </Field>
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

/** Loads the view, signs each change and looks into folders. */
function useProtonDrive() {
  const [load, setLoad] = React.useState<
    ViewLoad<GateProtonDriveView> | { status: "loading" }
  >({ status: "loading" })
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
          window.location.replace(expiredUnlockUrl(window.location.pathname))
          return
        }
        setLoad(next)
      })
      .catch(() => {
        // Aborted on unmount; nothing to show.
      })
    return () => controller.abort()
  }, [attempt])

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
    if (done) setAttempt((n) => n + 1)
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
      return save("add", "Signing…", () =>
        signDrive({ folders: [...folders, { id, ...folder }] }, () => [
          { id, ...read() },
        ])
      )
    },
    onRemove: (id: string) =>
      void save(id, "Removing…", () =>
        closeSetting("proton-drive", {
          folders: folders.filter((folder) => folder.id !== id),
        })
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
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading Proton Drive…
      </p>
    )
  if (load.status !== "ready")
    return (
      <div className="flex flex-col gap-3">
        <p role="alert" className="text-sm text-destructive">
          {load.status === "unreachable"
            ? "The gate did not answer. Check that Tailscale is connected."
            : "The Proton Drive settings could not be read."}
        </p>
        <Button
          variant="outline"
          onClick={state.onRetry}
          className="min-h-11 self-start"
        >
          Retry
        </Button>
      </div>
    )
  return (
    <>
      <p className="text-sm text-muted-foreground">
        eido reads only the folders listed here, and can change nothing in them.
        Their files join what eido searches on this Mac. Adding one takes your
        passkey.
      </p>
      {load.view.verified ? null : (
        <p role="alert" className="text-sm text-destructive">
          The stored folders could not be verified, so nothing is read from
          Proton Drive. Add them again.
        </p>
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
    <>
      <header className="flex flex-col gap-1">
        <Link
          href="/settings"
          className="inline-flex min-h-11 items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft aria-hidden className="size-4" />
          Settings
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Proton Drive</h1>
      </header>
      <div className="flex max-w-2xl flex-col gap-4">
        <ProtonDriveScreen {...state} />
      </div>
    </>
  )
}

export { ProtonDriveView }
