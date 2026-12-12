import type { GateSettingsModels, StackModelList } from "@eido/schemas"

// The local model profiles the settings toolkit may read (ADR 0015, #1210). The supervisor's list
// carries a model name and a quantization the owner may have typed for a profile they added. Ask
// gets the name only for a profile shipped in `model.lock`, whose names are public and committed,
// and a quantization only when it is a plain label. Nothing else leaves the supervisor's reply:
// the location, file name, hash and flags are not in `StackModelList` and are not added here.

type Profile = GateSettingsModels["profiles"][number]

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/
const QUANTIZATION = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/

/** The content-free view of the supervisor's model list. */
export function modelProfilesView(list: StackModelList): GateSettingsModels {
  return {
    active: list.active,
    profiles: list.profiles.map((profile): Profile => {
      const view: Profile = {
        id: profile.id,
        sizeBytes: profile.sizeBytes,
        disk: profile.disk,
        verified: profile.verified,
        origin: profile.origin,
        isDefault: profile.isDefault,
      }
      if (profile.origin === "lock" && MODEL_NAME.test(profile.model))
        view.model = profile.model
      if (QUANTIZATION.test(profile.quantization))
        view.quantization = profile.quantization
      return view
    }),
  }
}
