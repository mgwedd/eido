/**
 * The shortest wait before a read that failed on this Mac is made again. The first read after a
 * wake often starts before the network does, and half a minute later it is up.
 */
export const MAC_RETRY_MS = 30_000

/**
 * Runs `sync` now and every `intervalMs`, unref'd, and tracks the run in flight. `retryAt` is asked
 * after each run when the gate allows the next read; when the run did not get past this Mac, `sync`
 * runs again then instead of at the next tick.
 */
export function startSyncTimer(
  sync: () => Promise<void>,
  intervalMs: number,
  retryAt?: () => Promise<number | undefined>
): {
  stop: () => void
  inFlight: () => Promise<void> | undefined
  /** Runs one more, beside the timer. */
  runNow: () => void
} {
  let current: Promise<void> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const scheduleRetry = async (startedAt: number): Promise<void> => {
    if (retryAt === undefined || stopped) return
    // A gate that cannot say is asked again after the next tick.
    const at = await retryAt().catch(() => undefined)
    // An earlier time is an old failure's: this run read nothing, or failed for another reason.
    if (at === undefined || at < startedAt || stopped) return
    clearTimeout(retry)
    retry = setTimeout(run, Math.max(at + 1000 - Date.now(), MAC_RETRY_MS))
    retry.unref()
  }
  const run = (): void => {
    clearTimeout(retry)
    const startedAt = Date.now()
    const started = sync()
    current = started
    const settled = (): void => {
      if (current === started) current = undefined
      void scheduleRetry(startedAt)
    }
    void started.then(settled, settled)
  }
  const timer = setInterval(run, intervalMs)
  timer.unref()
  run()
  return {
    stop: () => {
      stopped = true
      clearInterval(timer)
      clearTimeout(retry)
    },
    inFlight: () => current,
    runNow: () => {
      if (!stopped) run()
    },
  }
}
