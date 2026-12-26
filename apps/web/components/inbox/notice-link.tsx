import Link from "next/link"
import { buttonVariants } from "@eido/ui/components/button"
import type { NoticeLink as To } from "@/lib/inbox/words"

/** Where the owner can do something about what a line says. */
export function NoticeLink({ link }: { link: To | undefined }) {
  return link === undefined ? null : (
    <Link
      href={link.href}
      className={buttonVariants({
        variant: "outline",
        className: "min-h-11 self-start",
      })}
    >
      {link.label}
    </Link>
  )
}
