/**
 * The APNs hosts the gate sends the native app's push through (#1176), as exact host names. This
 * is the one list: the gate sender dials the one its `EIDO_APNS_ENVIRONMENT` names, and
 * `infra/host/egress.ts` puts both on the gate user's pf allowlist. Both are HTTP/2 on port 443.
 */
export const APNS_HOSTS = Object.freeze({
  production: "api.push.apple.com",
  development: "api.sandbox.push.apple.com",
} as const)

export type ApnsEnvironment = keyof typeof APNS_HOSTS
