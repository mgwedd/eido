import { randomBytes } from "node:crypto"
import { rm } from "node:fs/promises"
import type { VaultKey } from "../vault/vault"
import {
  commandRunner,
  itemList,
  json,
  isRecord,
  oneValue,
  PassError,
  passTokenKey,
  records,
} from "./reader"
import type { FoundItem, PassReader, Ran, ReaderOptions } from "./reader"

// Proton Pass, through Proton's `pass-cli` (ADR 0021). The token goes in through the environment
// of the one login call; the CLI then keeps an encrypted session.

/** The key the CLI encrypts its session files with. Made here; the owner never sees it. */
const PASS_SESSION_KEY: VaultKey = {
  connector: "proton-pass",
  kind: "password",
  client: "read",
}

/** The field `pass-cli` finds a login's password under. */
const FIELD = "password"

/** The records under `key` of a `--output json` reply. */
const listed = (text: string, key: string) => {
  const parsed = json(text)
  return records(isRecord(parsed) ? parsed[key] : undefined)
}

export function createPassCli(options: ReaderOptions): PassReader {
  const { vault, sessionDir } = options
  const { queued, invoke: start, forget } = commandRunner(options)
  const token = () => vault.get(passTokenKey("proton_pass"))

  async function sessionKey(): Promise<string> {
    const stored = await vault.get(PASS_SESSION_KEY)
    if (stored !== undefined) return stored
    const made = randomBytes(32).toString("hex")
    await vault.set(PASS_SESSION_KEY, made)
    return made
  }

  const invoke = async (
    args: readonly string[],
    extra: Record<string, string>
  ): Promise<Ran> =>
    start(args, {
      PROTON_PASS_SESSION_DIR: sessionDir,
      PROTON_PASS_KEY_PROVIDER: "env",
      PROTON_PASS_ENCRYPTION_KEY: await sessionKey(),
      PROTON_PASS_DISABLE_TELEMETRY: "1",
      PROTON_PASS_NO_UPDATE_CHECK: "1",
      ...extra,
    })

  async function signIn(): Promise<void> {
    const stored = await token()
    if (stored === undefined) throw new PassError("no_token")
    await rm(sessionDir, { recursive: true, force: true })
    const { code } = await invoke(["login"], {
      PROTON_PASS_PERSONAL_ACCESS_TOKEN: stored,
    })
    if (code !== 0) throw new PassError("sign_in_failed")
  }

  /**
   * Runs a command, signing in once when it fails: a session lasts two hours, and the CLI reports
   * a lapsed one only by failing. With no token stored nothing runs, even on a live session.
   */
  async function command(
    args: readonly string[],
    extra: Record<string, string> = {}
  ): Promise<string> {
    if ((await token()) === undefined) throw new PassError("no_token")
    const first = await invoke(args, extra)
    if (first.code === 0) return first.stdout
    await signIn()
    const second = await invoke(args, extra)
    if (second.code !== 0) throw new PassError("not_readable")
    return second.stdout
  }

  return {
    read: (reference, reason) =>
      queued(async () =>
        oneValue(
          await command(
            [
              "item",
              "view",
              // `--flag=value`, so no value can be read as a flag of its own. Ids, never names: the
              // CLI takes the first of several items with one name.
              `--share-id=${reference.shareId}`,
              `--item-id=${reference.itemId}`,
              `--field=${reference.field}`,
            ],
            { PROTON_PASS_AGENT_REASON: reason }
          )
        )
      ),

    items: () =>
      queued(async () => {
        const vaults = listed(
          await command(["vault", "list", "--output=json"]),
          "vaults"
        )
        const found: FoundItem[] = []
        for (const vaultEntry of vaults) {
          const shareId = vaultEntry["share_id"]
          if (typeof shareId !== "string") continue
          const items = listed(
            await command([
              "item",
              "list",
              `--share-id=${shareId}`,
              "--filter-state=active",
              "--output=json",
            ]),
            "items"
          )
          for (const item of items)
            found.push({
              shareId,
              itemId: item["id"],
              vault: vaultEntry["name"],
              title: item["title"],
              field: FIELD,
            })
        }
        return itemList(found)
      }),

    forget: async () => {
      await forget()
      await vault.delete(PASS_SESSION_KEY)
    },
  }
}
