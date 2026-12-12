import Foundation

/// The one AppleScript the bridge runs to send a message (ADR 0014, decision 8). The gate sends
/// no script: it names the recipient handle, the service and the text, and the bridge passes them
/// to this script as `osascript` arguments, never spliced into its source. A changed script needs
/// a new hash here and a new bridge build.
public enum MessagesSendScript {
  public static let source = """
    on run argv
      set handleText to item 1 of argv
      set serviceName to item 2 of argv
      set body to item 3 of argv
      tell application "Messages"
        if serviceName is "SMS" then
          set targetAccount to 1st account whose service type = SMS
        else
          set targetAccount to 1st account whose service type = iMessage
        end if
        send body to participant handleText of targetAccount
      end tell
      return "sent"
    end run

    """

  /// `sha256Hex` of `source`'s UTF-8 bytes, pinned so an edit to the script is a visible change.
  public static let sha256 = "387526c39caa6f37f470968027c025d3cfa75da7d2ee5f6c797d18bb9d174643"

  /// The services the gate may name; anything else is refused before a script starts.
  public static let services: Set<String> = ["iMessage", "SMS"]

  /// The longest text the bridge sends (`packages/schemas` `messages.send`).
  public static let textLimit = 20_000

  /// The longest recipient handle: a phone number or an e-mail address, printable ASCII.
  public static let handleLimit = 320

  /// The same limit as every `osascript` op.
  public static let timeout: TimeInterval = 10

  /// The reply is the word `sent`; a longer one is a script that did something else.
  public static let outputLimit = 4 * 1024
}
