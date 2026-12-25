import type { BitwardenServer } from "@eido/schemas"
import {
  commandRunner,
  isRecord,
  itemList,
  json,
  oneValue,
  PassError,
  passTokenKey,
  records,
} from "./reader"
import type { PassReader, ReaderOptions } from "./reader"

// Bitwarden, through Secrets Manager's command `bws` and a machine account (ADR 0021). Not the
// password vault's `bw`: unlocking that opens the whole vault, and it has no smaller key to give.
// `bws` keeps an encrypted session under its home directory, which is the gate's own.

/** A Bitwarden secret is one value, with no fields to choose from. */
export const BITWARDEN_FIELD = "value"

export function createBwsCli(
  options: ReaderOptions & { server: Pick<BitwardenServer, "url"> }
): PassReader {
  const { vault, server } = options
  const { queued, invoke, forget } = commandRunner(options)

  async function command(args: readonly string[]): Promise<unknown> {
    const token = await vault.get(passTokenKey("bitwarden"))
    if (token === undefined) throw new PassError("no_token")
    const run = (words: readonly string[]) =>
      invoke(["--output=json", "--color=no", ...words], {
        BWS_ACCESS_TOKEN: token,
        ...(server.url === undefined ? {} : { BWS_SERVER_URL: server.url }),
      })
    const { code, stdout } = await run(args)
    if (code === 0) return json(stdout)
    // `bws` fails the same way for a bad secret and a bad token; this needs only the token.
    const signedIn = await run(["project", "list"])
    throw new PassError(signedIn.code === 0 ? "not_readable" : "sign_in_failed")
  }

  return {
    read: ({ itemId }) =>
      queued(async () => {
        const secret = await command(["secret", "get", "--", itemId])
        return oneValue(isRecord(secret) ? secret["value"] : undefined)
      }),

    // `bws` has no list without values, so the reply holds every secret the machine account can
    // read. Only names and ids are taken from it.
    items: () =>
      queued(async () => {
        const projects = new Map(
          records(await command(["project", "list"])).map((project) => [
            project["id"],
            project["name"],
          ])
        )
        return itemList(
          records(await command(["secret", "list"])).map((secret) => {
            const project = secret["projectId"]
            return {
              shareId:
                typeof project === "string"
                  ? project
                  : secret["organizationId"],
              itemId: secret["id"],
              vault: projects.get(project) ?? "No project",
              title: secret["key"],
              field: BITWARDEN_FIELD,
            }
          })
        )
      }),

    forget,
  }
}
