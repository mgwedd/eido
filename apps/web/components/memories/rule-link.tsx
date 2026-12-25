import Link from "next/link"
import { thingHref } from "@/lib/things"

/** A memory never says who may see or do what, so words that read like a rule get the way to one. */
export function RuleLink({ className = "" }: { className?: string }) {
  return (
    <Link
      href={thingHref("access")}
      className={`inline-flex min-h-11 items-center underline underline-offset-4 ${className}`}
    >
      Make it a rule
    </Link>
  )
}
