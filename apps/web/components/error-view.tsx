import type { ReactNode } from "react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button, buttonVariants } from "@eido/ui/components/button"
import { Card, CardContent } from "@eido/ui/components/card"
import { cn } from "@eido/ui/lib/utils"

/** The frame the error pages share: the Eido name over one card, like the 403 page. */
function Frame({
  code,
  title,
  children,
}: {
  code: string
  title: string
  children: ReactNode
}) {
  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-6 bg-background p-4 text-foreground">
      <p className="text-sm font-semibold tracking-wide">Eido</p>
      <Card className="w-full max-w-sm">
        <CardContent className="flex flex-col gap-5">
          <header className="flex flex-col gap-1.5">
            <p className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
              {code}
            </p>
            <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          </header>
          {children}
        </CardContent>
      </Card>
    </div>
  )
}

/** A plain link home. A full navigation, so it still works when the router is what broke. */
function HomeLink() {
  return (
    // A full navigation on purpose: next/link needs the router, and the global error page has none.
    // eslint-disable-next-line @next/next/no-html-link-for-pages
    <a
      href="/"
      className={cn(
        buttonVariants({ variant: "outline", size: "lg" }),
        "h-12 rounded-xl"
      )}
    >
      Go to Today
    </a>
  )
}

/**
 * A page or the whole app failed to render. The error's own text never shows (it can name
 * internals); the digest is the reference to look up in the server log.
 */
function ErrorView({
  digest,
  onRetry,
}: {
  digest?: string
  onRetry: () => void
}) {
  return (
    <Frame code="Error" title="Something went wrong">
      <Alert variant="destructive">
        <AlertDescription>This page failed to load.</AlertDescription>
      </Alert>
      {digest ? (
        <p className="text-xs text-muted-foreground">
          Reference <code className="font-mono">{digest}</code>
        </p>
      ) : null}
      <div className="flex flex-col gap-2">
        <Button
          type="button"
          size="lg"
          className="h-12 rounded-xl"
          onClick={onRetry}
        >
          Try again
        </Button>
        <HomeLink />
      </div>
    </Frame>
  )
}

/** No page at this address. */
function NotFoundView() {
  return (
    <Frame code="404" title="Page not found">
      <Alert role="status">
        <AlertDescription>There is no page at this address.</AlertDescription>
      </Alert>
      <HomeLink />
    </Frame>
  )
}

export { ErrorView, NotFoundView }
