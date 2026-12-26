"use client"

import { AdminModelView } from "@/components/admin-model-view"
import { AdminProvider } from "@/components/admin-step-up"
import { OutsideModels } from "@/components/inference-models"
import { OpenFull, UnlockedFor } from "@/components/settings-parts"
import type { ThingProps } from "@/components/things/context"

export default function ModelCard({ size }: ThingProps) {
  return (
    <AdminProvider>
      <div
        className={
          size === "card" ? "flex flex-col gap-3" : "flex flex-col gap-8"
        }
      >
        <UnlockedFor />
        <AdminModelView size={size} />
        <OutsideModels />
        {size === "card" ? (
          <OpenFull kind="model">All models on your Mac</OpenFull>
        ) : null}
      </div>
    </AdminProvider>
  )
}
