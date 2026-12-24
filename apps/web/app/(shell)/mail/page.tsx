import { Suspense } from "react"
import { MailView } from "@/components/mail-view"
import { MailLoading } from "@/components/route-loading"

export default function MailPage() {
  return (
    <Suspense fallback={<MailLoading />}>
      {/* Takes back the shell's padding: the two columns reach its edges. */}
      <div className="-mx-4 -mt-4 flex flex-1 md:-mx-8 md:-mt-6 md:-mb-12">
        <MailView />
      </div>
    </Suspense>
  )
}
