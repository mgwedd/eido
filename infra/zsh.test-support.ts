import { existsSync } from "node:fs"

/**
 * Whether to run the tests that need zsh. Every Mac has it and most Linux machines do not, so they
 * are left out without it; the macOS job in CI sets EIDO_ZSH_TESTS, and there a missing zsh fails.
 */
export const zshTests =
  existsSync("/bin/zsh") || process.env["EIDO_ZSH_TESTS"] === "1"
