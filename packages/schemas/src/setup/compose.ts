// The reply of GET /setup: features, problems and what is new for this person, in final words, so
// the web app and the iPhone app only draw it.
import type { GateSetup, SetupActionView, StackSetup } from "../generated/types"
import { featureViews, forYou, problems } from "./engine"
import type { Fact, Repair, SetupAction, SetupFeature } from "./model"

const REPAIRED: Record<Repair, string> = {
  "start-again": "Started eido again after a part of it stopped by itself.",
  "start-core": "Started the part that reads your mail and files again.",
  "restart-core": "Restarted the part that reads your mail and files.",
  "start-model": "Started the AI model again.",
  "apply-routes": "Put back the address your phone uses.",
  "start-relay-agent": "Started Claude's connection again.",
  "clean-old-versions": "Removed old versions of eido.",
  "mend-settings": "Put eido's settings right.",
}

function actionView(action: SetupAction): SetupActionView {
  switch (action.kind) {
    case "open": {
      const params = Object.entries(action.params ?? {})
      return {
        kind: "open",
        label: action.label,
        thing: action.thing,
        ...(params.length === 0
          ? {}
          : { params: params.map(([name, value]) => ({ name, value })) }),
      }
    }
    case "setting":
      return {
        ...action,
        settings: action.settings.map((field) => ({ ...field })),
      }
    default:
      return action
  }
}

/** Only the steps a fact answers for: without the Mac's records, the others would look undone. */
function answered(
  features: readonly SetupFeature[],
  facts: readonly Fact[]
): SetupFeature[] {
  const checks = new Set(facts.map(({ check }) => check))
  return features.map((feature) => ({
    ...feature,
    steps: feature.steps.filter(
      ({ done }) => done !== undefined && checks.has(done.check)
    ),
  }))
}

/**
 * `mac` is the supervisor's part, or undefined while it does not answer: then the platform and
 * plane are taken as the usual ones, only what the gate and core know is shown, and nobody is sent
 * to a step, since what the person already did or skipped is written on the Mac.
 */
export function composeSetup(
  features: readonly SetupFeature[],
  mac: StackSetup | undefined,
  facts: readonly Fact[]
): GateSetup {
  const install = mac?.install ?? { platform: "darwin", plane: "single" }
  const all = [...(mac?.facts ?? []), ...facts]
  const views = featureViews(
    mac === undefined ? answered(features, facts) : features,
    all,
    mac?.records ?? [],
    install
  )
  return {
    mac: mac === undefined ? "not-answering" : "answering",
    features: views.map(({ steps, ...feature }) => ({
      ...feature,
      steps: steps.map(({ opens, action, ...step }) => ({
        ...step,
        ...(opens === undefined ? {} : { opens: [...opens] }),
        action: actionView(action),
      })),
    })),
    problems: problems(features, all).map(({ fix, ...problem }) => ({
      ...problem,
      ...(fix === undefined ? {} : { fix: actionView(fix) }),
    })),
    forYou:
      mac === undefined
        ? []
        : forYou(views, mac.records).map(
            ({ feature, step }) => `${feature.id}/${step.id}`
          ),
    repaired: (mac?.repaired ?? []).map(({ repair, at }) => ({
      says: REPAIRED[repair],
      at,
    })),
  }
}
