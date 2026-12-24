export interface LineBill {
  id: number
  name: string
  /** YYYY-MM-DD. */
  dueAt: string
  paid: boolean
}

/** One place on the line: everything overdue, one day, or the days too far off to tell apart. */
export interface LinePoint {
  /** How far along the line, 0 to 100. */
  at: number
  label: string
  overdue: boolean
  bills: readonly LineBill[]
}

/** As many labels as fit beside each other in the narrowest card. */
const MOST_POINTS = 5
const LEAST_GAP = 100 / MOST_POINTS
/** The line covers at least two weeks, so one bill due tomorrow is not drawn at its far end. */
const SHORTEST_DAYS = 14
/** Days past this all sit at the end, so one far date does not push the near ones together. */
const FAR_DAYS = 60
const DAY_MS = 86_400_000

/** Whole days from the calendar date of `today` on this device to `date`; negative once it has passed. */
export function daysTo(date: string, today: Date): number {
  return Math.round(
    (Date.parse(date.slice(0, 10)) -
      Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) /
      DAY_MS
  )
}

function dayLabel(dueAt: string, days: number, today: Date): string {
  if (days < 0) return "Overdue"
  if (days === 0) return "Today"
  const date = new Date(dueAt)
  const format = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(
      date
    )
  if (days < 7) return format({ weekday: "short" })
  // Half a year ahead a month and day still say which year is meant.
  return days < 183
    ? format({ month: "short", day: "numeric" })
    : date.getUTCFullYear() === today.getFullYear()
      ? format({ month: "short" })
      : format({ month: "short", year: "numeric" })
}

type Group = LinePoint & { days: number }

/** Where the bills go on the line, in order of date. Nothing for no bills. */
export function billLine(
  bills: readonly LineBill[],
  today: Date
): readonly LinePoint[] {
  const groups = new Map<number, Group>()
  for (const bill of [...bills].sort(
    (a, b) => a.dueAt.localeCompare(b.dueAt) || a.id - b.id
  )) {
    const days = Math.max(daysTo(bill.dueAt, today), -1)
    const group = groups.get(days)
    groups.set(days, {
      days,
      at: 0,
      label: group?.label ?? dayLabel(bill.dueAt, days, today),
      overdue: days < 0,
      bills: [...(group?.bills ?? []), bill],
    })
  }

  const all = [...groups.values()]
  const near = all.filter((group) => group.days <= FAR_DAYS)
  const keep =
    all.length <= MOST_POINTS && all.length - near.length <= 1
      ? all.length
      : Math.min(near.length, MOST_POINTS - 1)
  const [firstLater, ...restLater] = all.slice(keep)
  const points = all.slice(0, keep)
  if (firstLater !== undefined)
    points.push(
      restLater.length === 0
        ? firstLater
        : {
            ...firstLater,
            days: FAR_DAYS,
            label: "Later",
            bills: [firstLater, ...restLater].flatMap((group) => group.bills),
          }
    )

  const span = Math.max(
    SHORTEST_DAYS,
    Math.min(points.at(-1)?.days ?? 0, FAR_DAYS)
  )
  const at = points.map(
    ({ days }) => (Math.min(Math.max(days, 0), FAR_DAYS) / span) * 100
  )
  // Push neighbours apart to the right, then back in from the end.
  for (let i = 1; i < at.length; i++)
    at[i] = Math.max(at[i] ?? 0, (at[i - 1] ?? 0) + LEAST_GAP)
  for (let i = at.length - 1; i >= 0; i--)
    at[i] = Math.min(at[i] ?? 0, 100 - (at.length - 1 - i) * LEAST_GAP)

  return points.map(({ label, overdue, bills: due }, index) => ({
    at: at[index] ?? 0,
    label,
    overdue,
    bills: due,
  }))
}

/** What the line shows, in words: "Overdue: Slip fee. Fri: Survey deposit, paid." */
export function billLineText(points: readonly LinePoint[]): string {
  return points
    .map(
      ({ label, bills }) =>
        `${label}: ${bills
          .map(({ name, paid }) => (paid ? `${name}, paid` : name))
          .join("; ")}.`
    )
    .join(" ")
}

/** Of older bills never marked paid, this many keep their place beside the next ones. */
const OVERDUE_KEPT = 2

/**
 * The few rows to show, in order of date: the latest overdue ones, then what comes next, then what
 * has no date. A pile of old overdue rows never pushes out what is due today.
 */
export function nextBills<
  Row extends { id: number; dueAt: string | null | undefined },
>(rows: readonly Row[], today: Date, limit: number): readonly Row[] {
  const dated = rows
    .flatMap((row) => (row.dueAt ? [{ row, dueAt: row.dueAt }] : []))
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.row.id - b.row.id)
  const overdue = dated.filter(({ dueAt }) => daysTo(dueAt, today) < 0)
  const next = dated.slice(overdue.length)
  const undated = rows.filter((row) => !row.dueAt)
  const kept = Math.max(OVERDUE_KEPT, limit - next.length - undated.length)
  return [
    ...overdue.slice(-kept).map(({ row }) => row),
    ...next.map(({ row }) => row),
    ...undated,
  ].slice(0, limit)
}
