on run
  tell application "Messages"
    set imessageAccounts to count of (every account whose service type = iMessage and enabled is true)
    set smsAccounts to count of (every account whose service type = SMS and enabled is true)
  end tell
  return (imessageAccounts as text) & " " & (smsAccounts as text)
end run
