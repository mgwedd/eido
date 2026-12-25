"use client"

import * as React from "react"

import { followSignOut } from "@/lib/auth/sign-out"

/** On every page: signing out in one tab signs out the others. Renders nothing. */
export function SignOutFollower(): null {
  React.useEffect(followSignOut, [])
  return null
}
