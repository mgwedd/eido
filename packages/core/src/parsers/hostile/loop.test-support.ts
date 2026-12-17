// A parser that never returns: the sandbox must kill it at the wall-clock limit. With a `pidFile`
// in its payload it first writes its process id there, so a test can watch it die.
import { writeFileSync } from "node:fs"
import { readJob } from "../child-io"

const { payload } = readJob()
if (
  typeof payload === "object" &&
  payload !== null &&
  "pidFile" in payload &&
  typeof payload.pidFile === "string"
) {
  writeFileSync(payload.pidFile, String(process.pid))
}
for (;;) {
  // spin
}
