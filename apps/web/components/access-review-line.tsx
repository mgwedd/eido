"use client"

import Link from "next/link"
import { X } from "lucide-react"

import { Button } from "@eido/ui/components/button"
import { useAccessReview } from "@/hooks/use-access-review"

/** Where the owner says which of the new defaults Claude gets. */
const REVIEW_HREF = "/settings/access?review=1"

/** One line on Today while new defaults wait for an answer. It can be put away. */
export function AccessReviewLine() {
  const review = useAccessReview()
  if (review === null || review.dismissed) return null
  return (
    <div className="flex items-center justify-between gap-2 text-sm">
      <p className="min-w-0">
        {review.stopped ?? "New defaults for Claude wait for your answer."}{" "}
        <Link
          href={REVIEW_HREF}
          className="inline-flex min-h-11 items-center underline underline-offset-4"
        >
          Choose
        </Link>
      </p>
      <Button
        variant="ghost"
        size="icon"
        className="size-11 shrink-0"
        aria-label="Not now"
        onClick={review.dismiss}
      >
        <X aria-hidden />
      </Button>
    </div>
  )
}

/** The mark on the settings row, for as long as they wait, also once the line was put away. */
export function AccessReviewMark() {
  return useAccessReview() === null ? null : (
    <Link
      href={REVIEW_HREF}
      className="inline-flex min-h-11 items-center text-xs underline underline-offset-4"
    >
      New defaults to answer
    </Link>
  )
}
