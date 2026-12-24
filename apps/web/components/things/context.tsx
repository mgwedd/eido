"use client"

import * as React from "react"

import type { ThingKind, ThingParams } from "@/lib/things"

export type ThingSize = "card" | "full"

/** Every thing's component takes these and loads what it shows itself. */
export type ThingProps = { params: ThingParams; size: ThingSize }

export type Open = (
  kind: ThingKind,
  params?: ThingParams,
  options?: { full?: boolean }
) => void

const OpenContext = React.createContext<Open>(() => undefined)
const TitleContext = React.createContext<(title: string | null) => void>(
  () => undefined
)

const ActiveContext = React.createContext(true)

/** Around the chat: what opening a thing does. */
export const OpenThingProvider = OpenContext.Provider
/** Around one card: who draws its title. */
export const ThingTitleProvider = TitleContext.Provider

/** Around one card: whether single-key shortcuts are its own (`hooks/use-keydown.ts` asks). */
export const ThingActiveProvider = ActiveContext.Provider

/** True for the card the owner opened or touched last, and outside any card. */
export function useThingActive(): boolean {
  return React.useContext(ActiveContext)
}

/** Opens another thing from inside a card. */
export function useOpenThing(): Open {
  return React.useContext(OpenContext)
}

/** Gives the card a title of its own, such as "3 waiting for you". Null keeps the usual one. */
export function useThingTitle(title: string | null): void {
  const setTitle = React.useContext(TitleContext)
  React.useEffect(() => {
    setTitle(title)
    return () => setTitle(null)
  }, [setTitle, title])
}
