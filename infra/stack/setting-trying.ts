// A setting saved in the app is tried: what reads it starts again with it, and when that fails it goes
// back (setup-routes.ts). What it was is written down before the file changes, so a try that is cut
// off, by a restart or a power cut, is undone at the next start instead of failing at every one.
// Only the keys that were set go back, and only while they still hold what was tried: whatever else
// was changed meanwhile stays.
import {
  isSettingKey,
  readStackSettings,
  writeStackSettings,
  type SettingsFiles,
  type StackSettings,
} from "./settings.ts"
import type { Platform } from "./config.ts"

/** One setting that is tried; null is a setting that is not in the file. */
export type Tried = { key: string; was: string | null; now: string | null }

export const triedBetween = (
  before: StackSettings,
  next: StackSettings,
  keys: readonly string[]
): Tried[] =>
  keys.filter(isSettingKey).map((key) => ({
    key,
    was: before[key] ?? null,
    now: next[key] ?? null,
  }))

export const formatTried = (tried: readonly Tried[]): string =>
  `${JSON.stringify(tried)}\n`

const isValue = (value: unknown): value is string | null =>
  value === null || typeof value === "string"

/** What was being tried; nothing for a file that is damaged, which then says nothing. */
export function parseTried(text: string): Tried[] {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return []
  }
  return Array.isArray(value)
    ? (value as unknown[]).flatMap((entry) =>
        typeof entry === "object" &&
        entry !== null &&
        "key" in entry &&
        "was" in entry &&
        "now" in entry &&
        typeof entry.key === "string" &&
        isValue(entry.was) &&
        isValue(entry.now)
          ? [{ key: entry.key, was: entry.was, now: entry.now }]
          : []
      )
    : []
}

/** Takes the tried settings back. Resolves with the ones that went back; throws for a damaged file. */
export function putBackTried(
  files: SettingsFiles,
  path: string,
  platform: Platform,
  tried: readonly Tried[]
): string[] {
  const settings = readStackSettings(files, path, platform)
  const back: string[] = []
  for (const { key, was, now } of tried) {
    if (!isSettingKey(key) || was === now || (settings[key] ?? null) !== now)
      continue
    if (was === null) delete settings[key]
    else settings[key] = was
    back.push(key)
  }
  if (back.length > 0) writeStackSettings(files, path, settings, platform)
  return back
}
