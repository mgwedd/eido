"use client"

import { tracedFetch } from "@/lib/traced-fetch"
import { Copy, Pause, Play, RefreshCw } from "lucide-react"
import * as React from "react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import { ToggleGroup, ToggleGroupItem } from "@eido/ui/components/toggle-group"
import { cn } from "@eido/ui/lib/utils"
import { AdminDevSkeleton } from "@/components/skeletons"
import {
  COPY_WINDOWS,
  copiedNotice,
  copyLogs,
  copyTrace,
  DEFAULT_WINDOW,
  type CopyWindow,
} from "@/lib/dev-panel/copy"
import { EGRESS_HINTS, type EgressReason } from "@/lib/dev-panel/egress"
import {
  LEVELS,
  mergeLogs,
  SERVICES,
  type Level,
  type LogRow,
  type Service,
} from "@/lib/dev-panel/logs"
import {
  controlText,
  coreAnswered,
  gateAnswered,
  healthSummary,
  loadPanel,
  loopbackUp,
  passkeyText,
  REFRESH_SECONDS,
  servePath,
  type PanelData,
} from "@/lib/dev-panel/panel"
import { buildReport } from "@/lib/dev-panel/report"
import { aboutInfo } from "@/lib/settings"

export type PanelState =
  { status: "loading" } | { status: "ready"; data: PanelData }

export type Filters = { services: Service[]; levels: Level[] }

export const ALL_FILTERS: Filters = {
  services: [...SERVICES],
  levels: [...LEVELS],
}

/** Every log row the server read, all files merged, newest first. */
export function allRows(data: PanelData): LogRow[] {
  if (data.server === null) return []
  return mergeLogs(data.server.logs.map((source) => source.rows))
}

/** The merged log rows the filters let through, newest first. */
export function visibleRows(data: PanelData, filters: Filters): LogRow[] {
  return allRows(data).filter(
    (row) =>
      filters.services.includes(row.service) &&
      filters.levels.includes(row.level)
  )
}

function Reason({ reason }: { reason: EgressReason }) {
  return (
    <span className="flex flex-col gap-0.5 text-sm">
      <code className="font-mono text-destructive">{reason}</code>
      <span className="text-muted-foreground">{EGRESS_HINTS[reason]}</span>
    </span>
  )
}

function State({ up, label }: { up: boolean; label: string }) {
  return <Badge variant={up ? "secondary" : "destructive"}>{label}</Badge>
}

function Row({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
      <span className="w-28 shrink-0 text-sm font-medium">{name}</span>
      {children}
    </li>
  )
}

function Detail({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-sm break-all text-muted-foreground">{children}</span>
  )
}

function ServicesCard({ data }: { data: PanelData }) {
  const { web, gate, core, server } = data
  const about = aboutInfo()
  const gateUp = gateAnswered(gate)
  const coreUp = coreAnswered(core)
  return (
    <Card>
      <CardHeader>
        <h2 className="text-base font-semibold">Services</h2>
      </CardHeader>
      <CardContent>
        <ul aria-label="Services" className="divide-y">
          <Row name="web">
            <State up={web.state === "up"} label={web.state} />
            <Detail>
              {web.latencyMs} ms
              {web.state === "up" ? ` · healthz ${web.status}` : ""}
              {about
                ? ` · ${about.version}${about.buildId ? ` (${about.buildId})` : ""}`
                : ""}
            </Detail>
          </Row>
          <Row name="gate">
            <State up={gateUp} label={gateUp ? "up" : "down"} />
            <Detail>{gate.latencyMs} ms</Detail>
          </Row>
          <Row name="gate control">
            <Detail>{controlText(gate.control)}</Detail>
          </Row>
          <Row name="passkey">
            <Detail>{passkeyText(gate.credential)}</Detail>
          </Row>
          <Row name="core">
            <State up={coreUp} label={coreUp ? "up" : "down"} />
            <Detail>
              {core.latencyMs} ms
              {core.kind === "refused" ? ` · refused ${core.status}` : ""}
              {core.kind === "invalid"
                ? " · answer did not match its schema"
                : ""}
            </Detail>
          </Row>
          {server?.probes.map((probe) => (
            <Row key={probe.service} name={`${probe.service} loopback`}>
              <State up={probe.state === "up"} label={probe.state} />
              <Detail>
                {probe.latencyMs} ms
                {probe.status === null ? "" : ` · ${probe.status}`}
              </Detail>
            </Row>
          ))}
          <Row name="serve">
            <Detail>
              via {data.origin}: gate{" "}
              {servePath(gateUp, loopbackUp(server, "gate"))}, core{" "}
              {servePath(coreUp, loopbackUp(server, "core"))}
            </Detail>
          </Row>
        </ul>
      </CardContent>
    </Card>
  )
}

function ConnectorsCard({ data }: { data: PanelData }) {
  const { core } = data
  return (
    <Card>
      <CardHeader>
        <h2 className="text-base font-semibold">Connectors</h2>
      </CardHeader>
      <CardContent>
        {core.kind !== "ok" ? (
          <p className="text-sm text-muted-foreground">
            Core did not answer with connector health.
          </p>
        ) : core.connectors.length === 0 ? (
          <p className="text-sm text-muted-foreground">No connectors.</p>
        ) : (
          <ul aria-label="Connectors" className="divide-y">
            {core.connectors.map((c) => (
              <li key={c.name} className="flex flex-col gap-1 py-2">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{c.name}</span>
                  <State up={c.health === "healthy"} label={c.health} />
                  {c.consecutiveFailures > 0 ? (
                    <Detail>{c.consecutiveFailures} failures</Detail>
                  ) : null}
                  {c.unavailable ? <Detail>session unavailable</Detail> : null}
                  {c.nextAttemptAt ? (
                    <Detail>next try {c.nextAttemptAt}</Detail>
                  ) : null}
                </span>
                {c.lastError ? <Detail>{c.lastError}</Detail> : null}
                {c.reason ? <Reason reason={c.reason} /> : null}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}

function TraceCopy({
  data,
  trace,
  onCopy,
}: {
  data: PanelData
  trace: string
  onCopy: OnCopy
}) {
  return (
    <>
      <code className="font-mono" title={trace}>
        trace {trace.slice(0, 8)}
      </code>
      <Button
        size="xs"
        variant="ghost"
        onClick={() => {
          const copied = copyTrace(allRows(data), trace)
          onCopy(
            copied.text,
            copiedNotice("trace", copied.count),
            "Could not copy the trace."
          )
        }}
      >
        <Copy aria-hidden />
        Copy trace
      </Button>
    </>
  )
}

function LogCard({
  data,
  rows,
  filters,
  onFilters,
  onCopy,
}: {
  data: PanelData
  rows: LogRow[]
  filters: Filters
  onFilters: (filters: Filters) => void
  onCopy: OnCopy
}) {
  const [span, setSpan] = React.useState<CopyWindow>(DEFAULT_WINDOW)
  const server = data.server
  const total =
    server?.logs.reduce((sum, source) => sum + source.rows.length, 0) ?? 0
  let message: { role: "status" | "alert"; text: string } | null = null
  if (server === null)
    message = {
      role: "alert",
      text: "Could not read the logs from the web server.",
    }
  else if (total === 0)
    message = {
      role: "status",
      text: "No lines in the gate, core, web or supervisor logs.",
    }
  else if (rows.length === 0)
    message = { role: "status", text: "No lines match the filters." }
  return (
    <Card>
      <CardHeader>
        <h2 className="text-base font-semibold">Log</h2>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-2">
          <ToggleGroup
            aria-label="Services"
            variant="outline"
            size="sm"
            multiple
            value={filters.services}
            onValueChange={(next) =>
              onFilters({
                ...filters,
                services: SERVICES.filter((s) => next.includes(s)),
              })
            }
          >
            {SERVICES.map((service) => (
              <ToggleGroupItem key={service} value={service}>
                {service}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <ToggleGroup
            aria-label="Levels"
            variant="outline"
            size="sm"
            multiple
            value={filters.levels}
            onValueChange={(next) =>
              onFilters({
                ...filters,
                levels: LEVELS.filter((l) => next.includes(l)),
              })
            }
          >
            {LEVELS.map((level) => (
              <ToggleGroupItem key={level} value={level}>
                {level}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <ToggleGroup
              aria-label="Copy window"
              variant="outline"
              size="sm"
              value={[span.value]}
              onValueChange={(next) => {
                const picked = COPY_WINDOWS.find((w) => next.includes(w.value))
                if (picked !== undefined) setSpan(picked)
              }}
            >
              {COPY_WINDOWS.map((option) => (
                <ToggleGroupItem key={option.value} value={option.value}>
                  {option.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <Button
              size="sm"
              variant="outline"
              disabled={server === null}
              onClick={() => {
                const copied = copyLogs(allRows(data), new Date(), span)
                onCopy(
                  copied.text,
                  copiedNotice("logs", copied.count),
                  "Could not copy the logs."
                )
              }}
            >
              <Copy aria-hidden />
              Copy logs
            </Button>
          </div>
        </div>
        {server === null ? null : (
          <ul aria-label="Log files" className="flex flex-wrap gap-2">
            {server.logs.map((source) => (
              <li key={source.service}>
                <Badge
                  variant={source.state === "ok" ? "outline" : "destructive"}
                  title={source.file}
                >
                  {source.service}.log {source.state}
                </Badge>
              </li>
            ))}
          </ul>
        )}
        {message === null ? null : (
          <p
            role={message.role}
            data-region="log"
            className={cn(
              "text-sm",
              message.role === "alert"
                ? "text-destructive"
                : "text-muted-foreground"
            )}
          >
            {message.text}
          </p>
        )}
        {rows.length === 0 ? null : (
          <ol aria-label="Log lines" className="divide-y">
            {rows.map((row, index) => (
              <li
                key={`${row.service}-${row.at ?? ""}-${index}`}
                data-level={row.level}
                className={cn(
                  "flex flex-col gap-1 py-2",
                  row.level === "error" && "border-l-2 border-destructive pl-2"
                )}
              >
                <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge
                    variant={row.level === "error" ? "destructive" : "outline"}
                  >
                    {row.level}
                  </Badge>
                  <span>{row.service}</span>
                  {row.event ? (
                    <code className="font-mono">{row.event}</code>
                  ) : null}
                  {row.at ? <time dateTime={row.at}>{row.at}</time> : null}
                  {row.trace === null ? null : (
                    <TraceCopy data={data} trace={row.trace} onCopy={onCopy} />
                  )}
                </span>
                <span className="font-mono text-xs break-all">{row.text}</span>
                {row.reason ? <Reason reason={row.reason} /> : null}
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  )
}

function ConfigCard({ data }: { data: PanelData }) {
  const server = data.server
  return (
    <Card>
      <CardHeader>
        <h2 className="text-base font-semibold">Config</h2>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {server === null ? (
          <p className="text-sm text-muted-foreground">
            The web server did not answer with its settings.
          </p>
        ) : (
          <>
            <ul aria-label="Stack" className="divide-y">
              <Row name="mode">
                <Detail>{server.mode}</Detail>
              </Row>
              <Row name="stack dir">
                <Detail>{server.dirs.stack}</Detail>
              </Row>
              <Row name="log dir">
                <Detail>{server.dirs.logs}</Detail>
              </Row>
              <Row name="gate data">
                <Detail>{server.dirs.gateData}</Detail>
              </Row>
            </ul>
            <ul aria-label="Settings" className="flex flex-wrap gap-2">
              {server.settings.map((setting) => (
                <li key={setting.name}>
                  <Badge variant={setting.set ? "secondary" : "outline"}>
                    {setting.name} {setting.set ? "set" : "unset"}
                  </Badge>
                </li>
              ))}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  )
}

/** Puts `text` on the clipboard and shows `done`, or `failed` when the browser refuses. */
export type OnCopy = (text: string, done: string, failed: string) => void

export type DevBodyProps = {
  state: PanelState
  filters: Filters
  paused: boolean
  notice: string
  onFilters: (filters: Filters) => void
  onTogglePause: () => void
  onRefresh: () => void
  onCopy: OnCopy
}

/** The panel for a given state; the container below owns the reads and the timer. */
export function DevBody({
  state,
  filters,
  paused,
  notice,
  onFilters,
  onTogglePause,
  onRefresh,
  onCopy,
}: DevBodyProps) {
  const data = state.status === "ready" ? state.data : null
  const rows = data === null ? [] : visibleRows(data, filters)
  const summary = data === null ? null : healthSummary(data)
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-sm text-muted-foreground">
          {paused ? "Paused" : `Refreshing every ${REFRESH_SECONDS} s`}
          {data ? ` · read ${data.readAt}` : ""}
        </span>
        <Button size="sm" variant="outline" onClick={onTogglePause}>
          {paused ? <Play aria-hidden /> : <Pause aria-hidden />}
          {paused ? "Resume" : "Pause"}
        </Button>
        <Button size="sm" variant="outline" onClick={onRefresh}>
          <RefreshCw aria-hidden />
          Refresh now
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={data === null}
          onClick={() => {
            if (data !== null)
              onCopy(
                buildReport(data, rows),
                "Report copied.",
                "Could not copy the report."
              )
          }}
        >
          <Copy aria-hidden />
          Copy report
        </Button>
      </div>
      <p
        role="status"
        data-region="notice"
        className="text-sm text-muted-foreground"
      >
        {notice}
      </p>
      {data === null || summary === null ? (
        <>
          <p role="status" data-region="summary" className="sr-only">
            Loading diagnostics…
          </p>
          <AdminDevSkeleton />
        </>
      ) : (
        <>
          {summary.role === "alert" ? (
            <Alert role="none" variant="destructive">
              <AlertDescription role="alert" data-region="summary">
                {summary.message}
              </AlertDescription>
            </Alert>
          ) : (
            <p role="status" data-region="summary" className="text-sm">
              {summary.message}
            </p>
          )}
          <ServicesCard data={data} />
          <ConnectorsCard data={data} />
          <LogCard
            data={data}
            rows={rows}
            filters={filters}
            onFilters={onFilters}
            onCopy={onCopy}
          />
          <ConfigCard data={data} />
        </>
      )}
    </div>
  )
}

/** Reads everything now and every REFRESH_SECONDS while not paused. */
export function AdminDevView() {
  const [state, setState] = React.useState<PanelState>({ status: "loading" })
  const [filters, setFilters] = React.useState<Filters>(ALL_FILTERS)
  const [paused, setPaused] = React.useState(false)
  const [notice, setNotice] = React.useState("")
  const [tick, setTick] = React.useState(0)

  React.useEffect(() => {
    let live = true
    void loadPanel({
      fetch: (input, init) => tracedFetch(input, init),
      now: () => performance.now(),
      date: () => new Date(),
      origin: window.location.origin,
    }).then((data) => {
      if (live) setState({ status: "ready", data })
    })
    return () => {
      live = false
    }
  }, [tick])

  React.useEffect(() => {
    if (paused) return
    const timer = setInterval(
      () => setTick((n) => n + 1),
      REFRESH_SECONDS * 1000
    )
    return () => clearInterval(timer)
  }, [paused])

  const copy = async (text: string, done: string, failed: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setNotice(done)
    } catch {
      setNotice(failed)
    }
  }

  return (
    <DevBody
      state={state}
      filters={filters}
      paused={paused}
      notice={notice}
      onFilters={setFilters}
      onTogglePause={() => setPaused((p) => !p)}
      onRefresh={() => setTick((n) => n + 1)}
      onCopy={(text, done, failed) => void copy(text, done, failed)}
    />
  )
}
