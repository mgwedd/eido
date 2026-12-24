// Entry point: hands the command, the tailscale CLI on PATH and the global fetch to main(). The ports
// are the stack's own (stack.env, and the environment over it) unless a flag names another. The
// resolve hook comes first, as in stack/bin.ts: settings.ts reaches @eido/schemas.
import "../ts-hooks.ts"

const { main } = await import("./cli.ts")
const { configFor } = await import("../stack/cli.ts")
const { stackEffects } = await import("../stack/effects.ts")
const { tailscaleBin } = await import("../stack/process-control.ts")
const { applyStackSettings, stackSettingsPath, wholeSettings } =
  await import("../stack/settings.ts")

const stack = stackEffects()
const { env, home, platform } = stack
const { serveFlags } = configFor(
  {
    ...stack,
    env: applyStackSettings(
      env,
      wholeSettings(stack.files, stackSettingsPath(env, home, platform))
    ),
  },
  "prod",
  "localhost"
)

const [command, ...flags] = process.argv.slice(2)
process.exitCode = await main(
  command === undefined ? [] : [command, ...serveFlags, ...flags],
  {
    tailscale: (args) => stack.exec(tailscaleBin(platform), args),
    fetch: (url) => fetch(url),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  }
)
