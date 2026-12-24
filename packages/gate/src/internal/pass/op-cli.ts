import {
  commandRunner,
  itemList,
  json,
  oneValue,
  PassError,
  passTokenKey,
  records,
} from "./reader"
import type { FoundItem, PassReader, ReaderOptions } from "./reader"

// 1Password, through its command `op` and a service account (ADR 0021). A service account reads
// only the vaults it was made with, never the owner's Personal or Private one. `op` keeps no
// session for one, so the token is in the environment of each call.

const ENVIRONMENT = {
  // Never the desktop app, whose approval opens a whole account and needs someone at the Mac.
  OP_BIOMETRIC_UNLOCK_ENABLED: "false",
  // No daemon that holds items between calls.
  OP_CACHE: "false",
}

export function createOpCli(options: ReaderOptions): PassReader {
  const { vault, sessionDir } = options
  const { queued, invoke, forget } = commandRunner(options)

  async function command(args: readonly string[]): Promise<string> {
    const token = await vault.get(passTokenKey("onepassword"))
    if (token === undefined) throw new PassError("no_token")
    const env = {
      ...ENVIRONMENT,
      OP_CONFIG_DIR: sessionDir,
      OP_SERVICE_ACCOUNT_TOKEN: token,
    }
    const { code, stdout } = await invoke(args, env)
    if (code === 0) return stdout
    // `op` fails the same way for a bad item and a bad token; listing vaults needs only the token.
    const signedIn = await invoke(["vault", "list", "--format=json"], env)
    throw new PassError(signedIn.code === 0 ? "not_readable" : "sign_in_failed")
  }

  return {
    // Ids, never names, which also makes it one request against the account's daily limit. The
    // settings hold a field to letters no reference gives a meaning to (`settings.ts`).
    read: ({ shareId, itemId, field }) =>
      queued(async () =>
        oneValue(
          await command([
            "read",
            "--no-newline",
            `op://${shareId}/${itemId}/${field}`,
          ])
        )
      ),

    // Vault by vault: `op item` wants one named when a service account can read several.
    items: () =>
      queued(async () => {
        const found: FoundItem[] = []
        for (const inVault of records(
          json(await command(["vault", "list", "--format=json"]))
        )) {
          const shareId = inVault["id"]
          if (typeof shareId !== "string") continue
          for (const item of records(
            json(
              await command([
                "item",
                "list",
                `--vault=${shareId}`,
                "--format=json",
              ])
            )
          ))
            found.push({
              shareId,
              itemId: item["id"],
              vault: inVault["name"],
              title: item["title"],
              field:
                item["category"] === "API_CREDENTIAL"
                  ? "credential"
                  : "password",
            })
        }
        return itemList(found)
      }),

    forget,
  }
}
