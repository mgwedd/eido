/**
 * Everything that can go wrong, in a word. Proton's own error text can hold a name from the
 * folder or an address, so it never leaves this process.
 */
export const READER_FAILURES = [
  /** Not a Proton Drive share link. */
  "bad_link",
  /** Proton did not open the link: it is gone, has expired, or the password is wrong. */
  "link_refused",
  /** The link lets people edit. */
  "not_view_only",
  /** The link is to one file, or is of a kind Proton no longer supports. */
  "not_a_folder",
  /** The item is not one the last listing of this folder found. */
  "not_listed",
  "too_large",
  /** The item could not be decrypted, or did not arrive whole. */
  "unreadable",
  "unreachable",
  "rate_limited",
  /** Proton's answers kept leading to more requests than one reading takes. */
  "too_many_requests",
  /** The SDK asked for something other than a read. */
  "not_a_read",
] as const
export type ReaderFailure = (typeof READER_FAILURES)[number]

export class ReaderError extends Error {
  readonly code: ReaderFailure
  /** The Proton storage host that did not answer, so a firewall that blocks it can be found. */
  readonly host: string | undefined

  constructor(code: ReaderFailure, host?: string) {
    super(`Proton Drive could not be read: ${code}`)
    this.name = "ReaderError"
    this.code = code
    this.host = host
  }
}
