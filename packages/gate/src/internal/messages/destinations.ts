export const MESSAGES_CONNECTOR = "messages"

/**
 * The one destination of `messages.send`. The send is an AppleScript run in the owner's session
 * through the session bridge (ADR 0017, decision 8), not an HTTPS call, so the URL is a fixed
 * label; the part after `messages:` is the connector operation the kind is pinned to.
 */
export const MESSAGES_SEND_DESTINATION = "messages:send_message"
