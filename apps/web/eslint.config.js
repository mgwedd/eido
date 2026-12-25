import { nextJsConfig } from "@eido/eslint-config/next-js"

/** @type {import("eslint").Linter.Config[]} */
export default [
  ...nextJsConfig,
  {
    // Every request to core, the gate or this app goes through `tracedFetch`, which sends the
    // trace id header (issue 1194). The helper reads the global; tests fake it.
    files: ["**/*.{ts,tsx}"],
    ignores: [
      "lib/traced-fetch.ts",
      "components/core-role-refresh.tsx",
      "test/**",
    ],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message:
            "Use tracedFetch from @/lib/traced-fetch: it sends the trace id header (issue 1194).",
        },
      ],
      // `window.fetch`, `globalThis.fetch` and `self.fetch` reach the same function.
      "no-restricted-properties": [
        "error",
        ...["window", "globalThis", "self"].map((object) => ({
          object,
          property: "fetch",
          message:
            "Use tracedFetch from @/lib/traced-fetch: it sends the trace id header (issue 1194).",
        })),
      ],
    },
  },
  {
    // Everything that asks for the owner's passkey goes through one module (ADR 0023), so a new
    // prompt cannot be added where nobody looks. test/passkey-sources.test.ts reads the files too.
    files: ["**/*.{ts,tsx}"],
    ignores: ["lib/auth/passkey.ts", "test/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...[
          "MemberExpression[property.name='credentials']",
          "MemberExpression[property.value='credentials']",
          "ObjectPattern > Property[key.name='credentials']",
        ].map((selector) => ({
          selector,
          message:
            "Use @/lib/auth/passkey: it is the one module that opens the passkey prompt (ADR 0023).",
        })),
      ],
    },
  },
]
