// Entry point: hands process.argv and the console to main().
import { main } from "./cli.ts"

process.exitCode = main(process.argv.slice(2), {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
})
