/** What a mail is stored under when its Message-ID alone could name another document as well. */
export const sharedRef = (messageId: string, sha256: string): string =>
  `${messageId}:${sha256}`

/** The id by which its connector finds a stored mail. */
export const connectorMessageId = (
  sourceRef: string,
  sha256: string
): string =>
  sourceRef.endsWith(`:${sha256}`)
    ? sourceRef.slice(0, -sha256.length - 1)
    : sourceRef
