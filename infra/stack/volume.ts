// The volume of the gate's data directory (#932): the gate keeps its private copy of the file
// helper there (#903). Node's `fs.statfs` does not return mount flags, so the gate cannot check
// them itself (ADR 0006); the stack's preflight reads them from `df -P` and `mount` instead.
// The session bridge checks the same flags on its copy directory (`FileHelperCopy.swift`, #906).

/** The device and mount point `df -P` prints for a path. The mount point may hold spaces. */
export function parseDf(
  stdout: string
): { device: string; mountPoint: string } | undefined {
  const line = stdout.split("\n")[1]
  const match =
    line === undefined ? null : /^(\S+)(?:\s+\d+){3}\s+\d+%\s+(.+)$/.exec(line)
  return match?.[1] === undefined || match[2] === undefined
    ? undefined
    : { device: match[1], mountPoint: match[2] }
}

/**
 * The options `mount` prints for the volume at `mountPoint` on `device`, as in
 * `/dev/disk4s1 on /Volumes/Drive (hfs, local, nodev, noowners, mounted by me)`. The line is
 * found by its start, not by splitting on ` on `, since a mount point can contain it.
 */
export function mountOptions(
  stdout: string,
  device: string,
  mountPoint: string
): string[] | undefined {
  const start = `${device} on ${mountPoint} (`
  const line = stdout
    .split("\n")
    .find((candidate) => candidate.startsWith(start) && candidate.endsWith(")"))
  return line === undefined
    ? undefined
    : line
        .slice(start.length, -1)
        .split(",")
        .map((option) => option.trim())
}

/**
 * Why the gate's copy of the file helper cannot be trusted on a volume with these `mount`
 * options, or undefined when it can: the volume is local, honours ownership and allows exec.
 * `noowners` is how `mount` shows `MNT_IGNORE_OWNERSHIP`: every file then reports the current
 * user as owner, so the owner and mode checks pass for a copy another user can swap.
 */
export function volumeProblem(options: readonly string[]): string | undefined {
  if (!options.includes("local")) return "is not a local volume"
  if (options.includes("noowners")) return "ignores ownership (noowners)"
  if (options.includes("noexec")) return "is mounted noexec"
  return undefined
}
