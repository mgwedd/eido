import { defineConfig } from "vitest/config"

// Coverage gate (issue #112): every package must stay at or above 90% on all four metrics.
export default defineConfig({
  test: {
    // The tests run real SRP, bcrypt and OpenPGP: seconds on a busy CI machine.
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: [
        "**/*.test.ts", // test files are not product code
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
