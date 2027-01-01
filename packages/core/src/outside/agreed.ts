import type { AskOutside } from "../ask/types"

/**
 * `outside` whose questions go to no AI but those the owner agreed to on the device they ask from.
 * It only takes away: the rules still decide what each of them gets. `undefined` leaves it as it is.
 */
export function onlyAgreed(
  outside: AskOutside,
  agreed: readonly string[] | undefined
): AskOutside {
  return agreed === undefined
    ? outside
    : { open: (asked) => outside.open({ ...asked, agreed }) }
}
