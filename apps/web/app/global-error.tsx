"use client"

import "@eido/ui/globals.css"

import { ErrorView } from "@/components/error-view"

/** Replaces the root layout when it fails, so it renders its own document. */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  return (
    <html lang="en" className="dark font-sans antialiased">
      <body>
        <ErrorView digest={error.digest} onRetry={reset} />
      </body>
    </html>
  )
}
