on zpad(n)
  set s to n as string
  if (count of s) is 1 then return "0" & s
  return s
end zpad

on isoDate(d)
  try
    if d is missing value then return ""
    set y to year of d as string
    set m to my zpad(month of d as integer)
    set dd to my zpad(day of d as integer)
    return y & "-" & m & "-" & dd
  on error
    return ""
  end try
end isoDate

on isoDateTime(d)
  try
    if d is missing value then return ""
    set y to year of d as string
    set m to my zpad(month of d as integer)
    set dd to my zpad(day of d as integer)
    set hh to (hours of d) as integer
    set mm to (minutes of d) as integer
    if hh is 0 and mm is 0 then
      return y & "-" & m & "-" & dd
    end if
    return y & "-" & m & "-" & dd & "T" & my zpad(hh) & ":" & my zpad(mm)
  on error
    return ""
  end try
end isoDateTime

on cleanVal(v)
  try
    if v is missing value then return ""
    return v as string
  on error
    return ""
  end try
end cleanVal

on todoRow(t, fs)
  tell application "Things3"
    set theStatus to (status of t) as string
    set theTags to ""
    try
      set theTags to (tag names of t) as string
    end try
    set theArea to ""
    try
      set theArea to name of area of t
    end try
    set theProject to ""
    try
      set theProject to name of project of t
    end try
    return (id of t as string) & fs & ¬
      my cleanVal(name of t) & fs & ¬
      theStatus & fs & ¬
      my cleanVal(notes of t) & fs & ¬
      theTags & fs & ¬
      theArea & fs & ¬
      theProject & fs & ¬
      my isoDate(due date of t) & fs & ¬
      my isoDateTime(activation date of t) & fs & ¬
      my isoDate(modification date of t) & fs & ¬
      my isoDate(creation date of t)
  end tell
end todoRow

on run argv
  set daysAhead to 7
  if (count of argv) is greater than or equal to 1 then
    try
      set daysAhead to (item 1 of argv as integer)
    end try
  end if
  set rs to character id 30
  set fs to character id 31
  -- Outside the tell block, so the scripting addition runs here and not in Things.
  set cutoff to (current date) + daysAhead * days
  set seen to {}
  set out to ""
  -- A whose clause on due date makes Things compare every to-do's date, and a to-do with no
  -- deadline fails it with "Can't make missing value into type date" (-1700). Things' AppleScript
  -- reference documents no whose clauses, only iterating a list's to dos, so walk each list and
  -- skip a to-do whose deadline is unset or unreadable. Upcoming holds scheduled to-dos that
  -- Anytime does not; a to-do in both is listed once.
  tell application "Things3"
    repeat with listRef in {"Inbox", "Anytime", "Upcoming"}
      repeat with t in to dos of list (listRef as string)
        set d to missing value
        try
          set d to due date of t
        end try
        if d is not missing value then
          if d is less than or equal to cutoff then
            set tid to id of t as string
            if seen does not contain tid then
              set end of seen to tid
              set row to my todoRow(t, fs)
              if out is "" then
                set out to row
              else
                set out to out & rs & row
              end if
            end if
          end if
        end if
      end repeat
    end repeat
  end tell
  return out
end run
