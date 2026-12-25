"use client"

import { useChanged, type Hearers } from "@/hooks/use-changed"

const readers: Hearers<void> = new Set()

/**
 * A card and its full size can both be on screen. `read` is called after a save in another one;
 * the answer is what to call after a save in this one, which has what it saved already.
 */
export const useSettingsChanged = (read: () => void): (() => void) =>
  useChanged(readers, read)
