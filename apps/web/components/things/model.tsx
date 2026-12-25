"use client"

import { Waypoints } from "lucide-react"

import { areaThing } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { AdminInferenceView } from "@/components/admin-inference-view"
import { AdminModelView } from "@/components/admin-model-view"
import { AdminProvider } from "@/components/admin-step-up"
import { OutsideProviders } from "@/components/outside-providers"
import { Group, OpenFull, UnlockedFor } from "@/components/settings-parts"
import { useOpenThing, type ThingProps } from "@/components/things/context"

export default function ModelCard({ size }: ThingProps) {
  const open = useOpenThing()
  return (
    <AdminProvider>
      <div
        className={
          size === "card" ? "flex flex-col gap-3" : "flex flex-col gap-8"
        }
      >
        <UnlockedFor />
        <AdminModelView size={size} />
        {size === "card" ? (
          <>
            <OutsideProviders />
            <div>
              <Button
                variant="outline"
                className="min-h-11"
                onClick={() =>
                  open("access", { thing: areaThing("email"), party: "claude" })
                }
              >
                <Waypoints aria-hidden />
                See what each one gets
              </Button>
            </div>
            <OpenFull kind="model">All models, routes and keys</OpenFull>
          </>
        ) : (
          <Group title="Outside providers">
            <AdminInferenceView />
          </Group>
        )}
      </div>
    </AdminProvider>
  )
}
