"use client"

import * as React from "react"

/** What only the server process knows, read once for the page. */
export type ServerFacts = {
  /** The commit the stack started this process from. */
  runningCommit?: string | undefined
  /** Whether this build has the developer panel. */
  devPanel: boolean
}

const ServerFactsContext = React.createContext<ServerFacts>({ devPanel: false })

export const ServerFactsProvider = ServerFactsContext.Provider

export function useServerFacts(): ServerFacts {
  return React.useContext(ServerFactsContext)
}
