import { AdminShell } from "@/components/admin-shell"
import { devPanelEnabled } from "@/lib/dev-panel/enabled"

export default function AdminLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return <AdminShell devPanel={devPanelEnabled()}>{children}</AdminShell>
}
