import { registerHooks } from "node:module"

// Proton builds its Drive SDK for a bundler, so Node needs two things from here to run it as it
// is: its files import each other without an extension, and they use `Uint8Array`'s base64 and hex
// methods, which this Node does not have yet. Loaded before the SDK, with `node --import`.

const SDK_FILE = /\/@protontech\/drive-sdk\/dist\/.*\.js$/

const isSdkFile = (url: string | undefined): boolean =>
  url !== undefined && SDK_FILE.test(url)

/** The paths to try for one of the SDK's own imports, in order; none for anything else. */
export function sdkCandidates(
  specifier: string,
  parent: string | undefined
): string[] {
  if (!/^\.\.?\//.test(specifier) || specifier.endsWith(".js")) return []
  if (!isSdkFile(parent)) return []
  return [`${specifier}.js`, `${specifier}/index.js`]
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    for (const candidate of sdkCandidates(specifier, context.parentURL)) {
      try {
        return nextResolve(candidate, context)
      } catch {
        // not this candidate; try the next one
      }
    }
    // The SDK reads its own version from its package.json.
    if (isSdkFile(context.parentURL) && specifier.endsWith("/package.json"))
      return {
        ...nextResolve(specifier, context),
        importAttributes: { type: "json" },
      }
    return nextResolve(specifier, context)
  },
})

function define(target: object, name: string, value: unknown) {
  if (!(name in target))
    Object.defineProperty(target, name, {
      value,
      configurable: true,
      writable: true,
    })
}

define(
  Uint8Array,
  "fromBase64",
  (text: string) => new Uint8Array(Buffer.from(text, "base64"))
)
define(Uint8Array.prototype, "toBase64", function (this: Uint8Array) {
  return Buffer.from(this).toString("base64")
})
define(Uint8Array.prototype, "toHex", function (this: Uint8Array) {
  return Buffer.from(this).toString("hex")
})
