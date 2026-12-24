"use client"

import { Slider as SliderPrimitive } from "@base-ui/react/slider"
import { cn } from "cn"

/**
 * One value on a scale. The label and the value's words go to the native range input inside the
 * thumb, so a screen reader says "Gets, a short summary" and not "45". The thumb's target is 44 px
 * high whatever its size on screen.
 */
function Slider({
  className,
  "aria-label": label,
  "aria-labelledby": labelledBy,
  "aria-describedby": describedBy,
  valueText,
  ...props
}: Omit<SliderPrimitive.Root.Props<number>, "children"> & {
  /** The value in words, for a screen reader. */
  valueText?: string
}) {
  return (
    <SliderPrimitive.Root
      data-slot="slider"
      className={cn("group/slider w-full data-disabled:opacity-50", className)}
      {...props}
    >
      <SliderPrimitive.Control className="flex h-11 w-full touch-none items-center select-none data-disabled:pointer-events-none">
        <SliderPrimitive.Track
          data-slot="slider-track"
          className="relative h-1.5 w-full rounded-full bg-muted"
        >
          <SliderPrimitive.Indicator
            data-slot="slider-range"
            className="rounded-full bg-primary"
          />
          <SliderPrimitive.Thumb
            data-slot="slider-thumb"
            aria-label={label}
            aria-labelledby={labelledBy}
            aria-describedby={describedBy}
            aria-valuetext={valueText}
            className="block size-6 rounded-full border-2 border-primary bg-background shadow-sm transition-shadow outline-none after:absolute after:-inset-2.5 hover:ring-3 hover:ring-ring/30 has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/50"
          />
        </SliderPrimitive.Track>
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  )
}

export { Slider }
