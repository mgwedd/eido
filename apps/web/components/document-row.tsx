import Link from "next/link"
import { FileText } from "lucide-react"
import { LinkRow, RowLink } from "@/components/list-parts"
import { ThingRow } from "@/components/things/marks"
import {
  formatDocumentDate,
  formatDocumentSource,
  formatDocumentType,
  formatSourceLabel,
  isLocalFile,
  parseFileLocation,
  type DocumentItem,
} from "@/lib/documents"
import { thingHref } from "@/lib/things"
import { documentParams, intentParams } from "@/lib/viewer-url"

/** The document's name, else where it came from and a short hash. */
export function documentName(
  doc: Pick<DocumentItem, "name" | "source" | "sha256">
): string {
  return (
    doc.name || `${formatSourceLabel(doc.source)} (${doc.sha256.slice(0, 8)})`
  )
}

/** Whether the file waits for the owner to approve its move to the Trash. */
export function waitsForTrash(
  doc: Pick<DocumentItem, "source" | "sourceRef">,
  pending: ReadonlySet<string>
): boolean {
  if (!isLocalFile(doc.source)) return false
  const place = parseFileLocation(doc.source, doc.sourceRef)
  return (
    place !== null &&
    (pending.has(place.path) || pending.has(`${place.root}/${place.path}`))
  )
}

const TRASH_WAITS = "Waiting for you to approve its move to Eido Trash"

/** A document in a list; full size also says whose it is, where from, and what was read in it. */
export function DocumentRow({
  doc,
  waiting,
  full,
}: {
  doc: DocumentItem
  waiting: boolean
  full: boolean
}) {
  const date = formatDocumentDate(doc.occurredAt ?? doc.ingestedAt)
  const about = [date, formatDocumentType(doc)]
  if (full)
    about.push(
      formatDocumentSource(doc.source, undefined, doc.mime),
      doc.entity.name
    )
  return (
    <LinkRow>
      <ThingRow
        mark={
          <FileText
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        }
        title={
          <RowLink href={thingHref("document", documentParams(doc.sha256))}>
            {documentName(doc)}
          </RowLink>
        }
        detail={
          <>
            {about.join(" · ")}
            {full && doc.typeSource === "user" ? " · Type set by you" : null}
            {waiting ? (
              <span className="block text-wait">{TRASH_WAITS}</span>
            ) : full && doc.keyFacts.length > 0 ? (
              <span className="flex flex-wrap gap-x-3">
                {doc.keyFacts.map((fact, index) =>
                  fact.href ? (
                    <Link
                      key={index}
                      href={thingHref("waiting", intentParams(fact.href))}
                      className="relative z-1 py-1 underline underline-offset-4"
                    >
                      {fact.text}
                    </Link>
                  ) : (
                    <span key={index} className="text-foreground">
                      {fact.text}
                    </span>
                  )
                )}
              </span>
            ) : null}
          </>
        }
      />
    </LinkRow>
  )
}
