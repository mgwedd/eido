"use client"

import RoutinesCard from "@/components/routines/routines-card"
import type { ThingProps } from "@/components/things/context"

export default function RoutinesThing(props: ThingProps) {
  const { routine, suggested } = props.params
  // Another routine named while the card is up opens as if the card were new.
  return <RoutinesCard key={[routine, suggested].join(" ")} {...props} />
}
