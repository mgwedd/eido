# packages/proton-drive

- Role: the process the gate starts to read one shared Proton Drive folder (ADR 0022). Only the gate runs it; nothing imports it. It imports no other workspace package but `packages/proton-crypto`, under the name `@protontech/crypto` that Proton's SDK asks for.
- Every request that leaves is matched against the list in `src/http.ts`. Adding one is a boundary change and needs the ADR.
- An error leaves as a word from `src/errors.ts`, never as text: Proton's own messages can hold file names.
- `src/sdk-hooks.ts` is what lets Node run the SDK without a bundler. `src/main.test.ts` runs it the way the gate does.
- Tests: the real SDK against `src/fake-drive.test-support.ts`, which encrypts with its own code.
