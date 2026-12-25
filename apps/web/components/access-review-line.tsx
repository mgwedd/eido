"use client"

import Link from "next/link"

import { Button, buttonVariants } from "@eido/ui/components/button"
import { Dot, ThingRow } from "@/components/things/marks"
import { useAccessReview } from "@/hooks/use-access-review"
import { thingHref } from "@/lib/things"

/** Where the owner says which of the new defaults Claude gets. */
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
        title={
          <p>
            {review.stopped ?? "New defaults for Claude wait for your answer."}
          </p>
        }
      />
      <div className="flex flex-wrap items-center gap-2">
        <Link
          href={REVIEW_HREF}
          className={buttonVariants({
            variant: "outline",
            className: "min-h-11",
          })}
        >
          Choose
        </Link>
        <Button variant="ghost" className="min-h-11" onClick={review.dismiss}>
          Not now
        </Button>
      </div>
    </div>
  )
}
