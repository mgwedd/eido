// The helper's inference socket in the host plane (#1069, ADR 0012): `eido-helper --bridge` serves
// Apple's on-device model for core on a second Unix socket, for core's OS user only. The socket
// lives in its own directory beside, not inside, the gate's session bridge directory: that
// directory admits `_eidogate` and nobody else, this one admits `_eidodata` and nobody else, so
// neither principal can reach the other's socket. Like the bridge's, the helper makes a fresh
// socket (mode 0600) at every start, so access comes from an ACL entry the directory's new files
// inherit, never from an entry on the socket. Pure functions that return `Step`s and text; the
// bridge module and `plane.ts` wire them in and nothing here touches the system.
import { asOwner, type Ace, type Step } from "./plane-base.ts"

export const INFERENCE_SOCKET_DIR_NAME = "inference"
export const INFERENCE_SOCKET_NAME = "on-device.sock"

/** The variable core reads to find the helper's inference socket (`packages/core/src/main.ts`). */
export const ON_DEVICE_SOCKET_ENV = "EIDO_ON_DEVICE_SOCKET"

/** `sizeof(sun_path)` on macOS, the terminating NUL included: a longer path cannot be bound. */
const SUN_PATH_BYTES = 104

const CHMOD = "/bin/chmod"
const INSTALL = "/usr/bin/install"
const RM = "/bin/rm"

export type InferencePaths = {
  /** Owned by the owner at 0700, under the owner's stack run dir, apart from the bridge's directory. */
  socketDir: string
  socket: string
}

export function inferencePaths(ownerRunDir: string): InferencePaths {
  const socketDir = `${ownerRunDir}/${INFERENCE_SOCKET_DIR_NAME}`
  return { socketDir, socket: `${socketDir}/${INFERENCE_SOCKET_NAME}` }
}

/** Throws on a socket path the helper could not bind, before any script is printed. */
export function checkInference(paths: InferencePaths): void {
  if (Buffer.byteLength(paths.socket) >= SUN_PATH_BYTES)
    throw new Error(
      `the inference socket path ${paths.socket} is ${String(Buffer.byteLength(paths.socket))} bytes; a Unix socket path must be shorter than ${String(SUN_PATH_BYTES)}`
    )
}

/**
 * The helper's flags. They come together or not at all: the helper refuses one without the
 * other, and `peerUser` is the user whose uid it checks on every connection.
 */
export function inferenceProgramArguments(
  paths: InferencePaths,
  peerUser: string
): string[] {
  return ["--inference-socket", paths.socket, "--inference-peer-user", peerUser]
}

/**
 * The ACL entries that let the core user, and nobody else, connect to the inference socket.
 * `searchPath` lists the directories above the socket dir, from the owner's home down to the
 * stack's run dir, which need `search` for the core user to reach it. The socket dir gets
 * `search` and one entry that only its new files inherit, so the socket the helper creates at
 * each start carries read and write for the core user. Nothing grants write on a directory.
 */
export function inferenceAces(
  paths: InferencePaths,
  coreUser: string,
  searchPath: readonly string[]
): Ace[] {
  const search = `${coreUser} allow search`
  return [
    ...searchPath.map((path) => ({ path, ace: search })),
    { path: paths.socketDir, ace: search },
    {
      path: paths.socketDir,
      ace: `${coreUser} allow read,write,file_inherit,only_inherit`,
    },
  ]
}

/**
 * The owner's inference socket directory at 0700, then its ACL entries. The caller has already
 * checked that the run dir exists (`install -d` would create it as root otherwise).
 */
export function inferenceSocketDirSteps(
  paths: InferencePaths,
  owner: string,
  aces: readonly Ace[]
): Step[] {
  const steps: Step[] = [
    { argv: [INSTALL, "-d", "-m", "0700", paths.socketDir] },
    ...aces.map(({ path, ace }) => ({ argv: [CHMOD, "+a", ace, path] })),
  ]
  return steps.map((step) => asOwner(owner, step))
}

/** Remove the directory after its ACL entries are gone. */
export function inferenceRemoveSteps(
  paths: InferencePaths,
  owner: string
): Step[] {
  return [asOwner(owner, { argv: [RM, "-rf", paths.socketDir] })]
}
