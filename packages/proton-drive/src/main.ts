import { serve } from "./serve.ts"

// Run by the gate only (`packages/gate/src/internal/proton-drive/reader.ts`):
// node --import ./src/sdk-hooks.ts ./src/main.ts
// The SDK fetches a file's blocks side by side. Once one fails, that failure is the answer, and the
// ones still under way have nobody left to tell.
process.on("unhandledRejection", () => undefined)
await serve(process.stdin, process.stdout)
