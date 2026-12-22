-- Undoes one change the gate made: puts back only the given fields, and only while the item is
-- still exactly as that change left it. The check and the writes are one run of this script.
-- Arguments: id, expected state, status, title, notes, tags, deadline, placement, container.
-- An empty status, placement or container keeps what is there; title, notes, tags and deadline
-- are empty to keep, or "=" followed by the value to set (which may itself be empty).
-- state:begin (identical in read-item-state and restore-item; a test compares the two)
on zpad(n)
  set s to n as string
  if (count of s) is 1 then return "0" & s
  return s
end zpad

on dayOf(d)
  if d is missing value then return ""
  return ((year of d) as string) & "-" & my zpad(month of d as integer) & "-" & my zpad(day of d as integer)
end dayOf

on stampOf(d)
  if d is missing value then return ""
  set h to hours of d
  set m to minutes of d
  if h is 0 and m is 0 then return my dayOf(d)
  return my dayOf(d) & "T" & my zpad(h) & ":" & my zpad(m)
end stampOf

on momentOf(d)
  if d is missing value then return ""
  return my dayOf(d) & "T" & my zpad(hours of d) & ":" & my zpad(minutes of d) & ":" & my zpad(seconds of d)
end momentOf

on textOf(v)
  if v is missing value then return ""
  return v as string
end textOf

on flag(b)
  if b then return "1"
  return "0"
end flag

on holds(listName, itemId)
  tell application "Things3"
    set memberIds to id of to dos of list listName
  end tell
  return memberIds contains itemId
end holds

on ownerId(itemId, wantsProject)
  tell application "Things3"
    try
      if wantsProject then
        set theOwner to project of to do id itemId
      else
        set theOwner to area of to do id itemId
      end if
      if theOwner is missing value then return ""
      return id of theOwner
    on error errMsg number errNum
      if errNum is -1728 then return ""
      error errMsg number errNum
    end try
  end tell
end ownerId

on openTwin(itemId)
  tell application "Things3"
    set itemName to name of to do id itemId
    set twinIds to id of (to dos whose name is itemName and status is open)
  end tell
  repeat with twinId in twinIds
    if (twinId as string) is not itemId then return true
  end repeat
  return false
end openTwin

-- Everything an undo depends on. Today, Anytime and the current date are left out: they change
-- on their own overnight.
on stateOf(itemId)
  set fs to character id 31
  tell application "Things3"
    if exists project id itemId then
      set t to project id itemId
      set itemType to "project"
      set childCount to (count of to dos of t) as string
    else
      set t to to do id itemId
      set itemType to "todo"
      set childCount to "0"
    end if
    set itemStatus to (status of t) as string
    set itemName to my textOf(name of t)
    set itemNotes to my textOf(notes of t)
    set itemTags to my textOf(tag names of t)
    set itemDue to my dayOf(due date of t)
    set itemActivation to my stampOf(activation date of t)
    set itemModified to my momentOf(modification date of t)
  end tell
  set itemProject to my ownerId(itemId, true)
  set itemArea to my ownerId(itemId, false)
  return itemType & fs & itemId & fs & itemStatus & fs & itemName & fs & itemNotes & fs & ¬
    itemTags & fs & itemDue & fs & itemActivation & fs & itemProject & fs & itemArea & fs & ¬
    my flag(my holds("Inbox", itemId)) & fs & my flag(my holds("Someday", itemId)) & fs & ¬
    my flag(my holds("Trash", itemId)) & fs & itemModified & fs & childCount & fs & "end"
end stateOf
-- state:end

on valuePart(arg)
  if (count of arg) is less than 2 then return ""
  return text 2 thru -1 of arg
end valuePart

on dateFrom(dayText)
  set d to current date
  set time of d to 0
  set day of d to 1
  set year of d to (text 1 thru 4 of dayText) as integer
  set month of d to (text 6 thru 7 of dayText) as integer
  set day of d to (text 9 thru 10 of dayText) as integer
  return d
end dateFrom

on run argv
  if (count of argv) is not 9 then error "restore-item needs nine arguments"
  set itemId to item 1 of argv
  set expected to item 2 of argv
  set newStatus to item 3 of argv
  set newTitle to item 4 of argv
  set newNotes to item 5 of argv
  set newTags to item 6 of argv
  set newDeadline to item 7 of argv
  set newPlacement to item 8 of argv
  set newContainer to item 9 of argv

  try
    set foundState to my stateOf(itemId)
  on error errMsg number errNum
    if errNum is -1728 then return "eido:item_changed"
    error errMsg number errNum
  end try
  considering case, diacriticals, hyphens, punctuation and white space
    set unchanged to (foundState is expected)
  end considering
  if not unchanged then return "eido:item_changed"
  -- Reopening a completed repeating to-do would leave two open copies.
  if newStatus is "open" then
    if my openTwin(itemId) then return "eido:item_changed"
  end if

  set dueDate to missing value
  if (my valuePart(newDeadline)) is not "" then set dueDate to my dateFrom(my valuePart(newDeadline))
  set startDate to missing value
  if newPlacement is not in {"", "inbox", "anytime", "someday"} then set startDate to my dateFrom(newPlacement)

  -- From here on a failure may leave Things partly restored.
  try
    tell application "Things3"
      if exists project id itemId then
        set t to project id itemId
      else
        set t to to do id itemId
      end if
      if newPlacement is "inbox" then
        move t to list "Inbox"
      else if newPlacement is "anytime" then
        move t to list "Anytime"
      else if newPlacement is "someday" then
        move t to list "Someday"
      else if startDate is not missing value then
        schedule t for startDate
      end if
      if newContainer is "none" then
        if my ownerId(itemId, true) is not "" then set project of t to missing value
        if my ownerId(itemId, false) is not "" then set area of t to missing value
      else if newContainer starts with "project:" then
        set project of t to project id (text 9 thru -1 of newContainer)
      else if newContainer starts with "area:" then
        set area of t to area id (text 6 thru -1 of newContainer)
      end if
      if newTitle is not "" then set name of t to my valuePart(newTitle)
      if newNotes is not "" then set notes of t to my valuePart(newNotes)
      if newTags is not "" then set tag names of t to my valuePart(newTags)
      if newDeadline is not "" then set due date of t to dueDate
      if newStatus is "open" then
        set status of t to open
      else if newStatus is "canceled" then
        set status of t to canceled
      end if
    end tell

    -- Things can drop a move without an error, so read back where the item ended up.
    tell application "Things3"
      if exists project id itemId then
        set t to project id itemId
      else
        set t to to do id itemId
      end if
      set startDay to my dayOf(activation date of t)
      set endStatus to (status of t) as string
    end tell
    set restored to true
    if newStatus is not "" and endStatus is not newStatus then set restored to false
    if newPlacement is "inbox" then
      if not my holds("Inbox", itemId) then set restored to false
    else if newPlacement is "someday" then
      if not my holds("Someday", itemId) then set restored to false
    else if newPlacement is "anytime" then
      if startDay is not "" or my holds("Inbox", itemId) then set restored to false
    else if newPlacement is not "" then
      if startDay is not newPlacement then set restored to false
    end if
    if newContainer is "none" then
      if my ownerId(itemId, true) is not "" or my ownerId(itemId, false) is not "" then set restored to false
    else if newContainer starts with "project:" then
      if my ownerId(itemId, true) is not (text 9 thru -1 of newContainer) then set restored to false
    else if newContainer starts with "area:" then
      if my ownerId(itemId, false) is not (text 6 thru -1 of newContainer) then set restored to false
    end if
    if not restored then return "eido:outcome_unknown"
    return itemId
  on error
    return "eido:outcome_unknown"
  end try
end run
