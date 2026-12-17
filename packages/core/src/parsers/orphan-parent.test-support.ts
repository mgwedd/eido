// A parent that starts a looping parse child with a long limit and then waits, so a test can
// kill this process and check that the orphaned child dies anyway (watchdog.ts).
// Arguments: the scratch root and the file the child writes its process id to.
import { join } from "node:path"
import { runInChild } from "./sandbox"

const [tmpRoot, pidFile] = process.argv.slice(2)
if (tmpRoot === undefined || pidFile === undefined) {
  throw new Error("usage: orphan-parent <tmpRoot> <pidFile>")
}
await runInChild({
  entry: join(import.meta.dirname, "hostile", "loop.test-support.ts"),
  payload: { pidFile },
  tmpRoot,
  limits: { timeoutMs: 600_000, heapMiB: 64, resultBytes: 1024 },
})
