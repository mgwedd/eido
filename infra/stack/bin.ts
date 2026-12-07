// Entry point: hands process.argv and the real effects (effects.ts) to main(). Run under plain
// `node`, so it loads the resolve hook first: @eido/schemas' sources import relative modules without
// an extension (cli.ts reaches them through settings.ts), which Node resolves only with the hook,
// and the hook has to be registered before those modules are linked, hence the dynamic imports.
import "../ts-hooks.ts"

const { main } = await import("./cli.ts")
const { stackEffects } = await import("./effects.ts")

process.exitCode = await main(process.argv.slice(2), stackEffects())
