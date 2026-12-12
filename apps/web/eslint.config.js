import { nextJsConfig } from "@eido/eslint-config/next-js"

/** @type {import("eslint").Linter.Config[]} */
export default [
  ...nextJsConfig,
  {
    // Every request to core, the gate or this app goes through `tracedFetch`, which sends the
    // trace id header (issue 1194). The helper reads the global; tests fake it.
    files: ["**/*.{ts,tsx}"],
    ignores: ["lib/traced-fetch.ts", "test/**"],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message:
            "Use tracedFetch from @/lib/traced-fetch: it sends the trace id header (issue 1194).",
        },
      ],
    },
  },
]
