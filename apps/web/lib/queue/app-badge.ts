import { serviceWorkers } from "@/lib/service-worker"
/** The tag the service worker gives the queue's alerts (`QUEUE_TAG` in public/sw-routing.js). */
export const QUEUE_TAG = "eido-queue"

/**
 * Makes the app's icon and the alerts already on the lock screen agree with the queue: the icon
 * carries the count, and once nothing waits it is cleared and the queue's old alerts are closed.
 * Neither is available in every browser; without them the count in the app is still right.
 */
export async function syncQueueAlerts(count: number): Promise<void> {
  await Promise.allSettled([
    setBadge(count),
    count === 0 ? closeQueueAlerts() : undefined,
  ])
}

async function setBadge(count: number): Promise<void> {
  // Setting 0 clears it.
  if ("setAppBadge" in navigator) await navigator.setAppBadge(count)
}

async function closeQueueAlerts(): Promise<void> {
  const registration = await serviceWorkers()?.getRegistration()
  const alerts = await registration?.getNotifications({ tag: QUEUE_TAG })
  alerts?.forEach((alert) => alert.close())
}
