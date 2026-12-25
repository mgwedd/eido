"use client"

import * as React from "react"

import { Button } from "@eido/ui/components/button"
import { Group } from "@/components/settings-parts"
import { useOpenThing } from "@/components/things/context"
import { Bullet } from "@/components/setup/marks"
import { ThingRow, ThingRows, type Mark } from "@/components/things/marks"
import { useServerFacts } from "@/components/things/server-facts"
import { formatDateTime } from "@/lib/connectors"
import {
  aboutInfo,
  chainReason,
  chainSummary,
  loadAuditChain,
  loadBackupStatus,
  type BackupStatus,
  type ChainStatus,
  type SectionLoad,
} from "@/lib/settings"

/** What the gate says of the last backup and of the record of every step. Null while it is read. */
export type RecordState = {
  backup: SectionLoad<BackupStatus> | null
  chain: SectionLoad<ChainStatus> | null
}

/** The last backup and the record of every step, read together and again on "Check now". */
export function useRecord() {
  const [record, setRecord] = React.useState<RecordState>({
    backup: null,
    chain: null,
  })
  const [checking, setChecking] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    void Promise.all([
      loadBackupStatus(controller.signal),
      loadAuditChain(controller.signal),
    ]).then(([backup, chain]) => {
      if (controller.signal.aborted) return
      setChecking(false)
      setRecord({ backup, chain })
    })
    return () => controller.abort()
  }, [attempt])
  const read = React.useCallback(() => setAttempt((n) => n + 1), [])
  const check = React.useCallback(() => {
    setChecking(true)
    read()
  }, [read])
  return { record, checking, check, read }
}

/** The words for a read that did not come back. */
const unread = (load: SectionLoad<unknown> | null): string | null =>
  load === null
    ? "Checking…"
    : load.status === "ready"
      ? null
      : load.status === "offline"
        ? "Can't reach the gate to check"
        : "Could not be checked"

function backupLine(load: RecordState["backup"]): {
  mark: Mark
  detail: React.ReactNode
} {
  if (load?.status !== "ready") return { mark: "past", detail: unread(load) }
  const { status, lastSuccess } = load.value
  if (status === "never_run" || lastSuccess === null)
    return { mark: "past", detail: "No backup yet" }
  return {
    mark: status === "fresh" ? "so" : "stopped",
    detail: (
      <>
        <time dateTime={lastSuccess}>{formatDateTime(lastSuccess)}</time>
        {status === "fresh" ? null : ", too old"}
      </>
    ),
  }
}

export function RecordRows({
  record,
  backupTold,
  checking,
  onCheck,
}: {
  record: RecordState
  /** Something above says already how the backup stands. */
  backupTold: boolean
  checking: boolean
  onCheck: () => void
}) {
  const backup = backupLine(record.backup)
  const chain = record.chain?.status === "ready" ? record.chain.value : null
  const why = chain === null ? null : chainReason(chain)
  return (
    <ThingRows aria-label={backupTold ? "Record" : "Backup and record"}>
      {backupTold ? null : (
        <li>
          <ThingRow
            mark={<Bullet mark={backup.mark} />}
            title="Backup"
            detail={<span data-slot="backup">{backup.detail}</span>}
          />
        </li>
      )}
      <li>
        <ThingRow
          mark={
            <Bullet
              mark={chain === null ? "past" : chain.ok ? "so" : "stopped"}
            />
          }
          title="Record of every step"
          detail={
            <>
              <span role="status" data-slot="record">
                {checking
                  ? "Checking…"
                  : chain === null
                    ? unread(record.chain)
                    : chainSummary(chain)}
              </span>
              {why === null ? null : (
                <span role="alert" className="block text-destructive">
                  {why}
                </span>
              )}
            </>
          }
        >
          <Button
            variant="outline"
            disabled={checking}
            onClick={onCheck}
            className="min-h-11"
          >
            Check now
          </Button>
        </ThingRow>
      </li>
    </ThingRows>
  )
}

/** The version that runs, with the way to a newer one. */
export function ThisVersion() {
  const { runningCommit, devPanel } = useServerFacts()
  const open = useOpenThing()
  const about = aboutInfo(undefined, runningCommit)
  return (
    <Group title="This version">
      <ThingRows>
        <li>
          <ThingRow
            title={about === null ? "Version" : `Version ${about.version}`}
            detail={
              about?.buildId ? (
                <span className="font-mono break-all">{about.buildId}</span>
              ) : undefined
            }
          >
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => open("update")}
            >
              Updates
            </Button>
          </ThingRow>
        </li>
        {devPanel ? (
          <li>
            <ThingRow title="Logs and diagnostics">
              <Button
                variant="outline"
                className="min-h-11"
                onClick={() => open("dev", {}, { full: true })}
              >
                Open
              </Button>
            </ThingRow>
          </li>
        ) : null}
      </ThingRows>
    </Group>
  )
}
