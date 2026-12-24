import type { Metadata } from "next"

import { PasswordManagerView } from "@/components/password-manager-view"

export const metadata: Metadata = { title: "Password manager" }

export default function Page() {
  return <PasswordManagerView />
}
