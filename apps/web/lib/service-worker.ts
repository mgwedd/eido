/**
 * This browser's service workers, or null where it has none. Some browsers leave the name on
 * `navigator` with nothing behind it, or throw when it is read (a sandboxed or private window).
 */
export function serviceWorkers(): ServiceWorkerContainer | null {
  try {
    const workers: ServiceWorkerContainer | undefined = navigator.serviceWorker
    return workers ?? null
  } catch {
    return null
  }
}
