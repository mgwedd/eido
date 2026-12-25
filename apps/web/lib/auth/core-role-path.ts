/**
 * The path the browser posts to for a fresh role assertion; the proxy answers it. It has a file of
 * its own because `core-role.ts` signs with node:crypto, which must stay out of the browser.
 */
export const CORE_ROLE_REFRESH_PATH = "/auth/core-role"
