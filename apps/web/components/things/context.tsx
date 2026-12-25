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

const ContentContext =
  React.createContext<React.RefObject<HTMLElement | null> | null>(null)

/** Says of one piece of work in a card whether some of it is not saved. */
export type TellUnsaved = (work: object, unsaved: boolean) => void

const UnsavedContext = React.createContext<TellUnsaved>(() => undefined)

/** Around the chat: what opening a thing does. */
export const OpenThingProvider = OpenContext.Provider
/** Around one card: who draws its title. */
export const ThingTitleProvider = TitleContext.Provider

/** Around one card: whether single-key shortcuts are its own (`hooks/use-keydown.ts` asks). */
export const ThingActiveProvider = ActiveContext.Provider

/** Around one card: the element everything the thing draws is in. */
export const ThingContentProvider = ContentContext.Provider

/** Around one card: who keeps it open while something in it is not saved. */
export const UnsavedWorkProvider = UnsavedContext.Provider

/** The element of the card this is in; null outside any card. */
export function useThingContent(): React.RefObject<HTMLElement | null> | null {
  return React.useContext(ContentContext)
}

/**
 * For every form in a card: while `unsaved`, opening another card never folds or closes this one,
 * and leaving the conversation or the page asks first. Only that there is something is said, never
 * what.
 */
export function useUnsavedWork(unsaved: boolean): void {
  const tell = React.useContext(UnsavedContext)
  React.useEffect(() => {
    if (!unsaved) return
    const work = {}
    tell(work, true)
    return () => tell(work, false)
  }, [tell, unsaved])
}

/**
 * The same for a form whose fields keep their own text, as one with a secret does: `onChange` goes
 * on the form, and `clear` is for when it is saved.
 */
export function useUnsavedForm(): { onChange: () => void; clear: () => void } {
  const [typed, setTyped] = React.useState(false)
  useUnsavedWork(typed)
  return { onChange: () => setTyped(true), clear: () => setTyped(false) }
}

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
