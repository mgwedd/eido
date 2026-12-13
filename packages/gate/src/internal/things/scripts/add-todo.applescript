on parseWhenOrDate(str)
  try
    if str is "" or str is missing value then return missing value
    set lower to str as string
    if lower is "today" then
      return current date
    else if lower is "tomorrow" then
      return (current date) + 1 * days
    end if
    set AppleScript's text item delimiters to "-"
    set parts to text items of str
    set AppleScript's text item delimiters to ""
    if (count of parts) is 3 then
      set d to current date
      set day of d to 1
      set year of d to (item 1 of parts as integer)
      set month of d to (item 2 of parts as integer)
      set day of d to (item 3 of parts as integer)
      set hours of d to 0
      set minutes of d to 0
      set seconds of d to 0
      return d
    end if
    return missing value
  on error
    return missing value
  end try
end parseWhenOrDate

-- Things 3's AppleScript dictionary has no "this evening" and no checklist items; only the
-- Things URL scheme does. The gate builds that URL (percent-encoded, in TypeScript) and passes it
-- as argument 6. This script opens it only when it is a things:///add URL, waits for the new
-- to-do to appear, and returns its id so the remaining fields are set the usual way.
-- Once the URL has been opened Things may already hold the item, so a failure after that point
-- is not a clean failure: the script prints the fixed marker below (never text from Things) and
-- the gate records the write as outcome unknown, so it is never run twice.
-- Polling stays under the 10 s limit on the script, so this marker is printed before the kill.
on findCreated(listName, itemName, cutoff)
  tell application "Things3"
    repeat 24 times
      set hits to {}
      try
        set hits to (to dos of list listName whose name is itemName and creation date is greater than or equal to cutoff)
      end try
      if (count of hits) is greater than 1 then error "more than one match"
      if (count of hits) is 1 then return id of item 1 of hits
      delay 0.25
    end repeat
  end tell
  error "Things did not create the to-do"
end findCreated

on run argv
  if (count of argv) is 0 then return ""
  set todoTitle to item 1 of argv
  set todoNotes to ""
  if (count of argv) is greater than or equal to 2 then
    set todoNotes to item 2 of argv
  end if
  set todoWhen to ""
  if (count of argv) is greater than or equal to 3 then
    set todoWhen to item 3 of argv
  end if
  set todoDeadline to ""
  if (count of argv) is greater than or equal to 4 then
    set todoDeadline to item 4 of argv
  end if
  set todoTags to ""
  if (count of argv) is greater than or equal to 5 then
    set todoTags to item 5 of argv
  end if

  set todoUrl to ""
  if (count of argv) is greater than or equal to 6 then
    set todoUrl to item 6 of argv
  end if
  set todoProject to ""
  if (count of argv) is greater than or equal to 7 then
    set todoProject to item 7 of argv
  end if
  set todoArea to ""
  if (count of argv) is greater than or equal to 8 then
    set todoArea to item 8 of argv
  end if

  set opened to false
  try
    tell application "Things3"
      -- An unknown project or area id fails here, before anything is created.
      if todoProject is not "" then
        if not (exists project id todoProject) then error "unknown project"
      end if
      if todoArea is not "" then
        if not (exists area id todoArea) then error "unknown area"
      end if
      if todoUrl is not "" then
        if todoUrl does not start with "things:///add?" then error "unexpected Things URL"
        set cutoff to current date
        set opened to true
        open location todoUrl
        if todoWhen is "evening" then
          set createdId to my findCreated("Today", todoTitle, cutoff)
        else
          set createdId to my findCreated("Inbox", todoTitle, cutoff)
        end if
        set newTodo to to do id createdId
      else
        set newTodo to make new to do at list "Inbox" with properties {name:todoTitle}
        -- The to-do exists from here, so a later failure is an unknown outcome too.
        set opened to true
      end if
      if todoNotes is not "" then
        set notes of newTodo to todoNotes
      end if
      if todoTags is not "" then
        set tag names of newTodo to todoTags
      end if
      if todoDeadline is not "" then
        set parsedDue to my parseWhenOrDate(todoDeadline)
        if parsedDue is not missing value then
          set due date of newTodo to parsedDue
        end if
      end if
      if todoWhen is "someday" then
        move newTodo to list "Someday"
      else if todoWhen is not "" then
        set parsedWhen to my parseWhenOrDate(todoWhen)
        if parsedWhen is not missing value then
          schedule newTodo for parsedWhen
        end if
      end if
      if todoProject is not "" then
        set project of newTodo to project id todoProject
      else if todoArea is not "" then
        set area of newTodo to area id todoArea
      end if
      return id of newTodo
    end tell
  on error errMsg number errNum
    if opened then return "eido:outcome_unknown"
    error errMsg number errNum
  end try
end run
