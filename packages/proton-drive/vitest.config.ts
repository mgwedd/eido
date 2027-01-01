import { defineConfig } from "vitest/config"

// Coverage gate (issue #112): every package must stay at or above 90% on all four metrics.
export default defineConfig({
  test: {
    // Every link is opened with real SRP, bcrypt and OpenPGP: seconds on a busy CI machine.
    testTimeout: 30_000,
    setupFiles: ["./src/sdk-hooks.ts"],
    // The SDK fetches a file's blocks side by side, and one that was changed on the way can fail before
    // the SDK waits for it. Its failure still is the answer, which the tests check. main.ts lets it go too.
    onUnhandledError: (error) => error.name !== "IntegrityError",
    // The SDK's files import each other the way a bundler resolves them, so Vite loads them.
    server: { deps: { inline: [/@protontech\/drive-sdk/] } },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: [
        "**/*.test.ts", // test files are not product code
        "**/*.test-support.ts", // test-only fakes, imported by tests only
        "src/main.ts", // two lines that run serve(); main.test.ts runs it as its own process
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
