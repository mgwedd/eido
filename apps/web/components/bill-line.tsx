import { Dot } from "@/components/things/marks"
import {
  billLine,
  billLineText,
  type LineBill,
  type LinePoint,
} from "@/lib/bill-line"

/** More dots than this in one place are counted instead. */
const MOST_DOTS = 3

function Point({ point }: { point: LinePoint }) {
  const over = point.bills.length - MOST_DOTS
  return (
    <span
      style={{ left: `${point.at}%` }}
      className="absolute top-0 flex -translate-x-1/2 flex-col items-center gap-1 whitespace-nowrap"
    >
      <span className="flex h-4 items-center gap-0.5">
        {point.bills.slice(0, MOST_DOTS).map((bill) => (
          <Dot
            key={bill.id}
            mark={bill.paid ? "so" : point.overdue ? "stopped" : "waits"}
          />
        ))}
        {over > 0 ? <span className="bg-card pl-0.5">+{over}</span> : null}
      </span>
      {point.label}
    </span>
  )
}

/** The next dates on a line, a dot for each bill. Nothing when no bill has a date. */
export function BillLine({
  bills,
  today,
}: {
  bills: readonly LineBill[]
  today: Date
}) {
  const points = billLine(bills, today)
  if (points.length === 0) return null
  return (
    <div
      role="img"
      aria-label={billLineText(points)}
      className="relative mx-7 mt-1 h-10 text-xs text-muted-foreground"
    >
      <span className="absolute -inset-x-7 top-[7px] border-t-2" />
      {points.map((point) => (
        <Point key={point.label} point={point} />
      ))}
    </div>
  )
}
