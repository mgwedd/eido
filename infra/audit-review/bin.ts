// Entry point: hands process.argv and the console to main(). Run under plain `node`, so it loads the
// resolve hook before the import of what reads @eido/schemas' sources.
import "../ts-hooks.ts"

const { main } = await import("./cli.ts")

process.exitCode = main(process.argv.slice(2), {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
})
