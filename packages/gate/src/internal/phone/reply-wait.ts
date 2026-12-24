/**
 * How long a reply waits for the writes it started. Ten writes, or one cleared inbox, can take
 * minutes, longer than a phone or a proxy holds a request open, so what has not finished by now is
 * reported `running`.
 */
export const REPLY_WAIT_MS = 20_000

/** What `work` answers within `ms`, or undefined while it still runs. A failure is thrown on. */
export async function within<T>(
  work: Promise<T>,
  ms: number = REPLY_WAIT_MS
): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
