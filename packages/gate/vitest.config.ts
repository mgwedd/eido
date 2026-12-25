import { defineConfig } from "vitest/config"

// The engine package.json asks for. On Node 22 the http client drops its error listener before a
// large body is written out, so a server that closes then leaves an uncaught "write EPIPE".
if (Number(process.versions.node.split(".")[0]) < 24)
  throw new Error(
    `The gate runs on Node 24 or later, and this is ${process.version}.`
  )

// Coverage gate (issue #112): every package must stay at or above 90% on all four metrics.
// Exclusions are explicit and short, one reason each. Logic is never excluded.
export default defineConfig({
  test: {
    // Gate tests start local servers and generate ephemeral TLS certificates. Keep
    // Windows CI from running many such files at once on its small runner.
    maxWorkers: process.platform === "win32" ? 2 : undefined,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: [
        "**/*.test.{ts,tsx}", // test files are not product code
        "**/*.test-support.ts", // test-only fakes and builders, imported by tests only
      ],
      reporter: ["text", "json-summary", "cobertura"],
      thresholds: {
        lines: 90,
        statements: 90,
        functions: 90,
        branches: 90,
      },
    },
  },
})
