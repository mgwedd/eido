// Argument readers for the remote assistant's tools (#1186). A tool's arguments come from a
// remote client, so each is read by type and bound here; nothing is cast.

export type Args = Readonly<Record<string, unknown>>

export class ArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ArgumentError"
  }
}

type TextRule = { min?: number; max: number; pattern?: RegExp; hint?: string }

function text(args: Args, key: string, rule: TextRule): string | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== "string")
    throw new ArgumentError(`${key} must be a string`)
  if (value.length < (rule.min ?? 0) || value.length > rule.max)
    throw new ArgumentError(
      `${key} must be ${String(rule.min ?? 0)} to ${String(rule.max)} characters`
    )
  if (rule.pattern !== undefined && !rule.pattern.test(value))
    throw new ArgumentError(`${key} must be ${rule.hint ?? "well formed"}`)
  return value
}

export function optionalText(
  args: Args,
  key: string,
  rule: TextRule
): string | undefined {
  return text(args, key, rule)
}

export function requiredText(args: Args, key: string, rule: TextRule): string {
  const value = text(args, key, rule)
  if (value === undefined) throw new ArgumentError(`${key} is required`)
  return value
}

export function optionalInteger(
  args: Args,
  key: string,
  min: number,
  max: number
): number | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  )
    throw new ArgumentError(
      `${key} must be a whole number from ${String(min)} to ${String(max)}`
    )
  return value
}

export function optionalBoolean(args: Args, key: string): boolean | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== "boolean")
    throw new ArgumentError(`${key} must be true or false`)
  return value
}

/** One of `choices`. Without a `fallback` the argument is required. */
export function oneOf<T extends string>(
  args: Args,
  key: string,
  choices: readonly T[],
  fallback: T | undefined
): T {
  const value = args[key]
  if (value === undefined) {
    if (fallback === undefined) throw new ArgumentError(`${key} is required`)
    return fallback
  }
  const match = choices.find((choice) => choice === value)
  if (match === undefined)
    throw new ArgumentError(`${key} must be one of ${choices.join(", ")}`)
  return match
}

export function optionalTextList(
  args: Args,
  key: string,
  maxItems: number,
  maxLength: number
): string[] | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > maxItems)
    throw new ArgumentError(
      `${key} must be a list of at most ${String(maxItems)} strings`
    )
  const items: string[] = []
  for (const item of value) {
    if (typeof item !== "string" || item.length < 1 || item.length > maxLength)
      throw new ArgumentError(
        `each ${key} entry must be 1 to ${String(maxLength)} characters`
      )
    items.push(item)
  }
  return items
}

/** Refuses any argument the tool does not declare, so a client cannot smuggle extra fields. */
export function onlyKeys(args: Args, allowed: readonly string[]): void {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key))
  if (extra.length > 0)
    throw new ArgumentError(`unexpected argument ${extra[0] ?? ""}`)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
