import type { Metadata, Viewport } from "next"
import { Geist, Geist_Mono } from "next/font/google"

import "@eido/ui/globals.css"
import { CoreRoleRefresh } from "@/components/core-role-refresh"
import { ServiceWorkerRegister } from "@/components/service-worker-register"
import { SignOutFollower } from "@/components/sign-out-follower"
import { ReachabilityProvider } from "@/components/reachability"
import { ThemeProvider } from "@/components/theme-provider"

const geistSans = Geist({ subsets: ["latin"], variable: "--font-geist-sans" })
const geistMono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-geist-mono",
})

export const metadata: Metadata = {
  title: { default: "Eido", template: "%s · Eido" },
  applicationName: "Eido",
  appleWebApp: {
    capable: true,
    title: "Eido",
    statusBarStyle: "black-translucent",
  },
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#09090b",
  colorScheme: "dark light",
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} font-sans antialiased`}
    >
      <body>
        <CoreRoleRefresh />
        <ThemeProvider>
          <ReachabilityProvider>{children}</ReachabilityProvider>
        </ThemeProvider>
        <ServiceWorkerRegister />
        <SignOutFollower />
      </body>
    </html>
  )
}
