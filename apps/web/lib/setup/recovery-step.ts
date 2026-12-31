import { findStep, loadSetup, recordStep } from "@/lib/setup/setup"

const STEP = "passkeys/recovery-key"
/** Going on never waits longer than this for it. */
const WAIT_MS = 2_000

async function tick(signal: AbortSignal): Promise<void> {
  try {
    const setup = await loadSetup(signal)
    const at = setup.kind === "ok" ? findStep(setup.value, STEP) : undefined
    if (at !== undefined && at.step.state !== "done")
      await recordStep({ step: STEP, version: at.step.version, state: "done" })
  } catch {
    // The setup asks for it then, which is what it does without this.
  }
}

/**
 * The person just said that the recovery key is somewhere safe, so the setup that opens next does
 * not ask the same thing first.
 */
export const recoveryKeySaved = (): Promise<void> =>
  Promise.race([
    tick(AbortSignal.timeout(WAIT_MS)),
    new Promise<void>((resolve) => setTimeout(resolve, WAIT_MS)),
  ])
