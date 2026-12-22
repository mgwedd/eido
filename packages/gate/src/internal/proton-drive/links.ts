import type { ProtonDriveFolder, ProtonDriveLinkSecret } from "@eido/schemas"
import type { Vault, VaultKey } from "../vault/vault"

// The secret half of each share link, in one vault entry. Each secret is kept with the token of
// the link it opens, so a folder signed again with another link never opens with the old one's.

const LINKS_KEY: VaultKey = {
  connector: "proton-drive",
  kind: "password",
  client: "read",
}

type Secret = { token: string; key: string; password?: string }
export type DriveLinks = Readonly<Record<string, Secret>>

function isSecret(value: unknown): value is Secret {
  return (
    typeof value === "object" &&
    value !== null &&
    "token" in value &&
    typeof value.token === "string" &&
    "key" in value &&
    typeof value.key === "string" &&
    (!("password" in value) || typeof value.password === "string")
  )
}

/** The stored links by folder id. An entry that cannot be parsed counts as none stored. */
export async function storedLinks(vault: Vault): Promise<DriveLinks> {
  const text = await vault.get(LINKS_KEY)
  if (text === undefined) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== "object" || parsed === null) return {}
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, Secret] =>
        isSecret(entry[1])
      )
    )
  } catch {
    return {}
  }
}

export const linkFor = (
  folder: ProtonDriveFolder,
  links: DriveLinks
): Secret | undefined => {
  const link = links[folder.id]
  return link?.token === folder.token ? link : undefined
}

/** The links these folders need: the new secrets, and the stored ones still in use. */
export function nextLinks(
  folders: readonly ProtonDriveFolder[],
  stored: DriveLinks,
  sent: readonly ProtonDriveLinkSecret[]
): { links: DriveLinks; missing: string[] } {
  const links: Record<string, Secret> = {}
  const missing: string[] = []
  for (const folder of folders) {
    const fresh = sent.find(({ id }) => id === folder.id)
    const link =
      fresh === undefined
        ? linkFor(folder, stored)
        : {
            token: folder.token,
            key: fresh.key,
            ...(fresh.password === undefined
              ? {}
              : { password: fresh.password }),
          }
    if (link === undefined) missing.push(folder.id)
    else links[folder.id] = link
  }
  return { links, missing }
}

export async function saveLinks(
  vault: Vault,
  links: DriveLinks
): Promise<void> {
  if (Object.keys(links).length === 0) await vault.delete(LINKS_KEY)
  else await vault.set(LINKS_KEY, JSON.stringify(links))
}
