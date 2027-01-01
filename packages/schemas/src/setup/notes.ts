import type { SetupFeature, SetupFor } from "./model"

/** One step as `whats-new/steps.json` holds it, so a version of eido can be asked what it needs of
 * the person without any of its code being run (scripts/setup-steps.ts writes and checks the file). */
export type StepNote = {
  /** `<feature>/<step>` */
  step: string
  version: number
  title: string
  changed?: string
  optional?: true
  only?: SetupFor
}

export const stepNotes = (features: readonly SetupFeature[]): StepNote[] =>
  features.flatMap(({ id: feature, steps }) =>
    steps.map(({ id, version, title, changed, optional, only }) => ({
      step: `${feature}/${id}`,
      version,
      title,
      ...(changed === undefined ? {} : { changed }),
      ...(optional === undefined ? {} : { optional }),
      ...(only === undefined ? {} : { only }),
    }))
  )
