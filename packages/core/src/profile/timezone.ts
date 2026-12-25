import type { ProfileStore } from "./store"

/** The zone the owner's days are counted in until their profile names one. */
const NO_TIMEZONE = "Etc/UTC"

/** The owner's IANA time zone now. Read it for each request: the owner travels and changes it. */
export async function ownersTimezone(
  profile: Pick<ProfileStore, "getProfile">
): Promise<string> {
  return (await profile.getProfile())?.timezone ?? NO_TIMEZONE
}
