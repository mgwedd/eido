import { Suspense } from "react"
import { MailView } from "@/components/mail-view"
import { MailLoading } from "@/components/route-loading"

export default function MailPage() {
  return (
    <Suspense fallback={<MailLoading />}>
      <MailView />
    </Suspense>
  )
}
