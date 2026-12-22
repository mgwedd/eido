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
