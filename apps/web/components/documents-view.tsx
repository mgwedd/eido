"use client"

import * as React from "react"
import { Search } from "lucide-react"
import { useRouter } from "next/navigation"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@eido/ui/components/input-group"
import { Kbd } from "@eido/ui/components/kbd"
import { ReadProblem } from "@/components/day-section"
import { DocumentRow, waitsForTrash } from "@/components/document-row"
import { DocumentsUpload } from "@/components/documents-upload"
import {
  BusinessFilter,
  CardFoot,
  FilterPills,
  ListNote,
  LoadingRows,
  LoadMore,
  OpenButton,
} from "@/components/list-parts"
import type { ThingSize } from "@/components/things/context"
import { ThingRows } from "@/components/things/marks"
import { useBusinesses } from "@/hooks/use-businesses"
import { usePages } from "@/hooks/use-pages"
import { useWorkChanged } from "@/hooks/use-work-changed"
import { threadHref } from "@/lib/things"
import {
  formatSourceLabel,
  loadDocumentsList,
  loadPendingTrashKeys,
  type DocumentItem,
} from "@/lib/documents"
import { moreDueText } from "@/lib/today-due-soon"

const CARD_ROWS = 5
const PAGE_ROWS = 50

function SearchBox({
  value,
  onSearch,
}: {
  value: string
  onSearch: (query: string) => void
}) {
  const [typed, setTyped] = React.useState(value)
  const waits = typed.trim() !== "" && typed.trim() !== value
  return (
    <form
      role="search"
      onSubmit={(event) => {
        event.preventDefault()
        onSearch(typed.trim())
      }}
    >
      <InputGroup className="h-11">
        <InputGroupAddon>
          <Search aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          enterKeyHint="search"
          aria-label="Search documents"
          placeholder="Search documents"
          value={typed}
          onChange={(event) => {
            const next = event.currentTarget.value
            setTyped(next)
            // Core finds whole words, so it is asked on Enter; an emptied box shows the latest again.
            if (next === "") onSearch("")
          }}
        />
        {waits ? (
          <InputGroupAddon align="inline-end" className="py-0">
            <InputGroupButton type="submit" className="h-11 text-sm">
              Search
              <Kbd aria-hidden className="hidden pointer-fine:inline-flex">
                Enter
              </Kbd>
            </InputGroupButton>
          </InputGroupAddon>
        ) : null}
      </InputGroup>
    </form>
  )
}

export interface DocumentsViewProps {
  initialEntity?: string
  initialSource?: string
  initialQuery?: string
  size?: ThingSize
}

/** The latest documents and a search; full size also filters and uploads. */
export function DocumentsView({
  initialEntity = "all",
  initialSource = "all",
  initialQuery = "",
  size = "full",
}: DocumentsViewProps) {
  const full = size === "full"
  const router = useRouter()
  const [entity, setEntity] = React.useState(initialEntity)
  const [source, setSource] = React.useState(initialSource)
  const [query, setQuery] = React.useState(initialQuery.trim())
  // Core has no list of sources: the filter offers those seen so far.
  const [sources, setSources] = React.useState<readonly string[]>([])
  const businesses = useBusinesses()
  const { state, reload, retry, loadMore } = usePages<
    DocumentItem,
    ReadonlySet<string>
  >(JSON.stringify([entity, source, query]), async (offset, signal) => {
    const [result, pending] = await Promise.all([
      loadDocumentsList(signal, {
        entity,
        source,
        q: query,
        limit: PAGE_ROWS,
        offset,
      }),
      loadPendingTrashKeys(signal),
    ])
    if (result.status !== "ok") return result
    const { documents, nextOffset } = result.data
    setSources((seen) =>
      [...new Set([...seen, ...documents.map((doc) => doc.source)])].sort()
    )
    return {
      status: "ok",
      page: { rows: documents, nextOffset, extra: pending },
    }
  })
  // A file that was to go to the trash went there, or stays.
  useWorkChanged(reload)

  const rows = state.status === "ready" ? state.page.rows : []
  const shown = full ? rows : rows.slice(0, CARD_ROWS)
  const hidden = rows.length - shown.length
  const filters = {
    ...(entity === "all" ? {} : { entity }),
    ...(source === "all" ? {} : { source }),
    ...(query === "" ? {} : { q: query }),
  }
  return (
    <div className="@container flex flex-col gap-3">
      <SearchBox value={query} onSearch={setQuery} />
      {full ? (
        <>
          <DocumentsUpload
            onUploaded={reload}
            onOpenThread={(id) => router.push(threadHref(id))}
          />
          <div className="flex flex-wrap gap-3">
            <BusinessFilter
              businesses={businesses}
              value={entity}
              onChange={setEntity}
            />
            {sources.length > 1 || source !== "all" ? (
              <FilterPills
                label="Source"
                value={source}
                options={[
                  { value: "all", label: "Anywhere" },
                  ...[...new Set([...sources, source])]
                    .filter((name) => name !== "all")
                    .map((name) => ({
                      value: name,
                      label: formatSourceLabel(name),
                    })),
                ]}
                onChange={setSource}
              />
            ) : null}
          </div>
        </>
      ) : null}
      {state.status === "loading" ? (
        <LoadingRows label="Loading documents…" rows={full ? 6 : 3} />
      ) : state.status !== "ready" ? (
        <ReadProblem text="Couldn't load your documents." onRetry={retry} />
      ) : (
        <>
          {rows.length === 0 ? (
            <ListNote>
              {query !== ""
                ? `No documents about “${query}”.`
                : Object.keys(filters).length > 0
                  ? "No documents with these filters."
                  : "No documents yet."}
            </ListNote>
          ) : (
            <ThingRows aria-label="Documents">
              {shown.map((doc) => (
                <DocumentRow
                  key={doc.sha256}
                  doc={doc}
                  full={full}
                  waiting={waitsForTrash(doc, state.page.extra)}
                />
              ))}
            </ThingRows>
          )}
          {full ? (
            <LoadMore
              more={state.more}
              hasNext={state.page.nextOffset !== null}
              onLoadMore={loadMore}
            />
          ) : (
            <CardFoot>
              <OpenButton kind="documents" params={filters}>
                {hidden === 0
                  ? "All documents"
                  : moreDueText(hidden, state.page.nextOffset !== null)}
              </OpenButton>
              <OpenButton kind="documents">Upload</OpenButton>
            </CardFoot>
          )}
        </>
      )}
    </div>
  )
}
