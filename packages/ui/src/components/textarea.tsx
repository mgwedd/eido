"use client"

import * as React from "react"
import { cn } from "cn"
import { useFitText } from "@eido/ui/hooks/use-fit-text"

function Textarea({
  className,
  ref,
  ...props
}: React.ComponentProps<"textarea">) {
  const box = React.useRef<HTMLTextAreaElement>(null)
  React.useImperativeHandle<
    HTMLTextAreaElement | null,
    HTMLTextAreaElement | null
  >(ref, () => box.current)
  useFitText(box, props.value)
  return (
    <textarea
      ref={box}
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full resize-none rounded-2xl border border-transparent bg-input/50 px-2.5 py-2 text-base transition-[color,box-shadow] duration-200 outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
