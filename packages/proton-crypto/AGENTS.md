# packages/proton-crypto

- Role: takes the place of Proton's `@protontech/crypto` for `packages/proton-drive`, because that package is GPL-3.0. Never add the original, or code copied from it.
- It reads only: decrypt, verify, hash and the client half of SRP. Everything that encrypts, signs or makes a key throws. Keep it so.
- The SRP vector in `src/srp.test.ts` was made with Proton's own library; a change that breaks it is wrong.
- `openpgp` is pinned to 6.3.2: 6.3.3 adds a dependency.
