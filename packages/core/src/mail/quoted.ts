import { beforeQuote } from "@eido/schemas"

/**
 * What a mail says itself: everything up to where it starts to repeat an earlier one. What comes
 * after that is left out too, since a long line that was broken carries on without a mark.
 */
export const withoutQuoted = (body: string): string =>
  beforeQuote(body).text.trimEnd()
