"use client"

import Link from "next/link"
import { X } from "lucide-react"

import { Button, buttonVariants } from "@eido/ui/components/button"
import { Dot, ThingRow } from "@/components/things/marks"
import { useAccessReview } from "@/hooks/use-access-review"
import { thingHref } from "@/lib/things"

/** Where the owner says which of the new defaults to allow, and for whom. */
const REVIEW_HREF = thingHref("access", { review: "1" })

/**
 * One row on My day while new defaults wait for an answer. It can be put away; the Everything list
 * goes on saying it.
 */
export function AccessReviewLine() {
  const review = useAccessReview()
  if (review === null || review.dismissed) return null
  return (
    <div className="flex flex-col">
      <ThingRow
        mark={<Dot mark="waits" />}
        title={<p>New defaults for {review.names}</p>}
      >
        <Link
          href={REVIEW_HREF}
          className={buttonVariants({
            variant: "outline",
            className: "min-h-11",
          })}
        >
          Choose
        </Link>
        <Button
          variant="ghost"
          size="icon"
          className="-ml-2 size-11 text-muted-foreground"
          aria-label="Not now"
          title="Not now"
          onClick={review.dismiss}
        >
          <X aria-hidden />
        </Button>
      </ThingRow>
      {review.stopped === undefined ? null : (
        <p className="pl-6.5 text-sm">{review.stopped}</p>
      )}
    </div>
  )
}
