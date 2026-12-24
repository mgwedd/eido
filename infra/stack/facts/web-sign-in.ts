// The extra web sign-in (docs/auth0-setup.md), for an owner who turned it on; without it people sign
// in with a passkey and nothing here is asked for. The file is read for key names; only
// APP_BASE_URL's value is compared, and no value leaves this function.
import { parseEnv } from "node:util"

import { fact } from "@eido/schemas"

import { pathsFor } from "../config.ts"
import { setting, type Found, type HostProbe } from "./probe.ts"

/** The keys apps/web reads from .env.local at start. */
export const WEB_ENV_KEYS = [
  "AUTH0_DOMAIN",
  "AUTH0_CLIENT_ID",
  "AUTH0_CLIENT_SECRET",
  "AUTH0_SECRET",
  "APP_BASE_URL",
  "EIDO_OWNER_EMAIL",
] as const

/** `edgeOrigin` is eido's own address, or undefined when it is not known or not asked about. */
export function webSignInFact(
  probe: HostProbe,
  edgeOrigin: string | undefined
): Found {
  const relative = pathsFor(probe.platform).join("apps", "web", ".env.local")
  const path = pathsFor(probe.platform).join(probe.repoRoot, relative)
  const text = probe.files.read(path)
  const values = text === undefined ? {} : parseEnv(text)
  const on =
    setting(probe.env, "AUTH0_DOMAIN") !== undefined ||
    setting(probe.env, "EIDO_ASSISTANT_EMAILS") !== undefined ||
    setting(values, "EIDO_ASSISTANT_EMAILS") !== undefined ||
    Object.keys(values).some((key) => key.startsWith("AUTH0_"))
  if (!on) return { fact: fact("phone-access.sign-in", "passkey") }

  if (text === undefined)
    return {
      fact: fact("phone-access.sign-in", "missing"),
      technical: `${path} is missing; ${relative.replace(".env.local", ".env.example")} is its template`,
      stopsStart: true,
    }
  const missing = WEB_ENV_KEYS.filter((key) => (values[key] ?? "") === "")
  if (missing.length > 0)
    return {
      fact: fact("phone-access.sign-in", "incomplete", String(missing.length)),
      technical: `${path} has no value for ${missing.join(", ")}`,
      stopsStart: true,
    }
  const listed = (values["APP_BASE_URL"] ?? "")
    .split(",")
    .map((entry) => entry.trim().replace(/\/$/, ""))
  return edgeOrigin === undefined || listed.includes(edgeOrigin)
    ? {
        fact: fact("phone-access.sign-in", "ok"),
        technical: `${path} has the six settings`,
      }
    : {
        fact: fact("phone-access.sign-in", "wrong-address"),
        technical: `APP_BASE_URL in ${path} does not include ${edgeOrigin}`,
        stopsStart: true,
      }
}
