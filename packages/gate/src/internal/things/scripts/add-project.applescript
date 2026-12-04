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

-- Things 3's AppleScript dictionary has no "this evening"; only the Things URL scheme does. The
-- gate builds a things:///add-project URL (percent-encoded, in TypeScript) and passes it as
-- argument 7. This script opens it only when it has that prefix, waits for the new project to
-- appear, and returns its id so the remaining fields are set the usual way.
-- Once the URL has been opened Things may already hold the project, so a failure after that point
-- is not a clean failure: the script prints the fixed marker below (never text from Things) and
-- the gate records the write as outcome unknown, so it is never run twice.
-- Polling stays under the 10 s limit on the script, so this marker is printed before the kill.
on findCreated(itemName, cutoff)
  tell application "Things3"
    repeat 24 times
      set hits to {}
      try
        set hits to (projects whose name is itemName and creation date is greater than or equal to cutoff)
      end try
      if (count of hits) is greater than 1 then error "more than one match"
      if (count of hits) is 1 then return id of item 1 of hits
      delay 0.25
    end repeat
  end tell
  error "Things did not create the project"
end findCreated

on run argv
  if (count of argv) is 0 then return ""
  set projTitle to item 1 of argv
  set projNotes to ""
  if (count of argv) is greater than or equal to 2 then set projNotes to item 2 of argv
  set projWhen to ""
  if (count of argv) is greater than or equal to 3 then set projWhen to item 3 of argv
  set projDeadline to ""
  if (count of argv) is greater than or equal to 4 then set projDeadline to item 4 of argv
  set projTags to ""
  if (count of argv) is greater than or equal to 5 then set projTags to item 5 of argv
  set projArea to ""
  if (count of argv) is greater than or equal to 6 then set projArea to item 6 of argv

  set projUrl to ""
  if (count of argv) is greater than or equal to 7 then set projUrl to item 7 of argv

  set opened to false
  try
    tell application "Things3"
      set targetArea to missing value
      if projArea is not "" then
        try
          set targetArea to area projArea
        on error
          try
            set targetArea to area id projArea
          end try
        end try
      end if
      if projUrl is not "" then
        if projUrl does not start with "things:///add-project?" then error "unexpected Things URL"
        set cutoff to current date
        set opened to true
        open location projUrl
        set newProj to project id (my findCreated(projTitle, cutoff))
        if targetArea is not missing value then
          set area of newProj to targetArea
        end if
      else if targetArea is not missing value then
        set newProj to make new project at targetArea with properties {name:projTitle}
      else
        set newProj to make new project with properties {name:projTitle}
      end if
      if projNotes is not "" then
        set notes of newProj to projNotes
      end if
      if projTags is not "" then
        set tag names of newProj to projTags
      end if
      if projDeadline is not "" then
        set parsedDue to my parseWhenOrDate(projDeadline)
        if parsedDue is not missing value then
          set due date of newProj to parsedDue
        end if
      end if
      if projWhen is "someday" then
        move newProj to list "Someday"
      else if projWhen is not "" then
        set parsedWhen to my parseWhenOrDate(projWhen)
        if parsedWhen is not missing value then
          schedule newProj for parsedWhen
        end if
      end if
      return id of newProj
    end tell
  on error errMsg number errNum
    if opened then return "eido:outcome_unknown"
    error errMsg number errNum
  end try
end run
