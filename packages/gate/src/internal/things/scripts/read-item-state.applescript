-- Prints what one to-do or project holds now, so the gate can make the undo of its next change.
-- Argument: the id. Reads only. The fields before the state are what the clock can change.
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

on run argv
  if (count of argv) is not 1 then error "read-item-state needs an id"
  set itemId to item 1 of argv
  set fs to character id 31
  set itemState to my stateOf(itemId)
  return my dayOf(current date) & fs & my flag(my holds("Today", itemId)) & fs & ¬
    my flag(my holds("Anytime", itemId)) & fs & my flag(my openTwin(itemId)) & fs & itemState
end run
