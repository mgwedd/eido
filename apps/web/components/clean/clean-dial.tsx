"use client"

import { CLEAN_DIAL_MAX } from "@eido/schemas"
import { Slider } from "@eido/ui/components/slider"
import { cn } from "@eido/ui/lib/utils"
import { nearestStop, STOP, STOPS } from "@/lib/clean/text"

/** One stop on from the dial, so an arrow key never stands between two. */
export function keyStop(dial: number, value: number): number {
  if (value <= 0 || value >= CLEAN_DIAL_MAX)
    return value <= 0 ? 0 : CLEAN_DIAL_MAX
  const next =
    value > dial
      ? Math.floor(dial / STOP) * STOP + STOP
      : Math.ceil(dial / STOP) * STOP - STOP
  return Math.max(0, Math.min(CLEAN_DIAL_MAX, next))
}

export function CleanDial({
  dial,
  hidden,
  onDial,
}: {
  dial: number
  hidden: number
  onDial: (dial: number) => void
}) {
  const reached = Math.round(dial / STOP)
  const count = `${String(hidden)} hidden`
  return (
    <div className="flex flex-col">
      <Slider
        aria-label="How much to hide"
        min={0}
        max={CLEAN_DIAL_MAX}
        value={dial}
        getAriaValueText={() => `Up to ${STOPS[reached]?.name ?? ""}, ${count}`}
        onValueChange={(value, { reason }) => {
          onDial(
            reason === "drag" || reason === "track-press"
              ? value
              : keyStop(dial, value)
          )
        }}
        onValueCommitted={(value, { reason }) => {
          if (reason === "drag" || reason === "track-press")
            onDial(nearestStop(value))
        }}
      />
      <div className="flex justify-between" aria-hidden="true">
        {STOPS.map(({ name }, index) => (
          <button
            key={name}
            type="button"
            tabIndex={-1}
            onClick={() => {
              onDial(index * STOP)
            }}
            className={cn(
              "flex flex-col items-center gap-1 text-xs text-muted-foreground",
              index <= reached && "text-foreground"
            )}
          >
            <span
              className={cn(
                "size-1.5 rounded-full bg-muted-foreground/40",
                index <= reached && "bg-primary"
              )}
            />
            <span className={cn(index !== reached && "hidden @lg:inline")}>
              {name}
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}
