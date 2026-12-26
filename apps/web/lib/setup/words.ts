const NUMBERS = [
  "No",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
  "Six",
  "Seven",
  "Eight",
  "Nine",
] as const

/** "One thing", "Two things", "12 things". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${NUMBERS[n] ?? String(n)} ${n === 1 ? one : many}`
}
