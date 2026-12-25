import {
  PASS_MANAGER_NAMES,
  type GatePassView,
  type PassManager,
} from "@eido/schemas"

type Commands = GatePassView["commands"]

/** Every manager's command in one state, but for those named. */
export const passCommands = (
  state: Commands[PassManager],
  but: Partial<Commands> = {}
): Commands =>
  ({
    ...Object.fromEntries(PASS_MANAGER_NAMES.map((name) => [name, state])),
    ...but,
  }) as Commands

/** Made-up tokens in the form each manager makes them, built from parts so no scanner takes one for a real token. */
export const OP_TOKEN = `ops_${"fake".repeat(4)}`
export const BWS_TOKEN = `0.${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.fake:fake`
