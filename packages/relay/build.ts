// Bundles the relay into one file, dist/mcp-relay.mjs, which is all its
// container copies. The same sources and the same dependency versions give the
// same bytes wherever the checkout is, so a pull that changes nothing here does
// not restart a running relay. Run by Node as it is: erasable TypeScript only.

import { build, type Plugin } from "esbuild"
import { chmodSync, existsSync, readFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { dirname, join } from "node:path"

export const BUNDLE = "dist/mcp-relay.mjs"

interface Manifest {
  name?: string
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

/** The package.json of the package that a directory belongs to. */
function manifestOf(dir: string): Manifest {
  const file = join(dir, "package.json")
  const manifest = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as Manifest)
    : undefined
  if (manifest?.name !== undefined) return manifest
  if (dirname(dir) === dir) return {}
  return manifestOf(dirname(dir))
}

/**
 * Only what a package declares goes in. A library that tries to load something
 * it does not declare (an optional extra) would otherwise take in whatever the
 * workspace happens to have installed for other packages.
 */
const declaredOnly: Plugin = {
  name: "declared-only",
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, (args) => {
      if (args.kind === "entry-point" || isBuiltin(args.path)) return undefined
      const name = args.path
        .split("/")
        .slice(0, args.path.startsWith("@") ? 2 : 1)
        .join("/")
      const from = manifestOf(args.resolveDir)
      const optionalPeer = from.peerDependenciesMeta?.[name]?.optional === true
      const declared =
        name === from.name ||
        from.dependencies?.[name] !== undefined ||
        (from.peerDependencies?.[name] !== undefined && !optionalPeer)
      return declared ? undefined : { external: true }
    })
  },
}

/** Builds the bundle of the relay package in `packageDir` into `outfile`. */
export async function buildRelay(
  packageDir: string,
  outfile: string = join(packageDir, BUNDLE)
): Promise<void> {
  await build({
    absWorkingDir: packageDir,
    entryPoints: ["src/relay/cli.ts"],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    // Also keeps file paths, which differ between checkouts, out of the output.
    minify: true,
    keepNames: true,
    // The shared tsconfig files must not change what comes out.
    tsconfigRaw: "{}",
    // express and its libraries are CommonJS and call require().
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);',
    },
    plugins: [declaredOnly],
    logLevel: "warning",
  })
  // The image layer holds the file's mode, which otherwise follows the umask.
  chmodSync(outfile, 0o644)
}

if (import.meta.main) await buildRelay(import.meta.dirname)
