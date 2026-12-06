#!/usr/bin/env bash
# no-attribution.sh  (PreToolUse hook for Bash)
#
# Blocks `git commit`, `gh pr create|edit|comment` and `gh issue create|edit|comment`
# when the command text, or a file it reads (-F, --file, --body-file), carries an AI
# attribution line: a co-author trailer for an assistant, or a "Generated with" footer.
# The repo rule (CLAUDE.md, conventional-commits.md) is to push neither; this enforces it.
# On a hit: one line on stderr, exit 2 (Claude Code feeds that back to the model).
# Silent and exit 0 for every other command, and when jq is missing.
# Needs jq. Reads the hook JSON on stdin (tool_input.command).

command -v jq >/dev/null 2>&1 || exit 0
cmd=$(jq -r '.tool_input.command // empty' 2>/dev/null) || exit 0
[ -n "$cmd" ] || exit 0

case "$cmd" in
  *"git commit"*|*"gh pr create"*|*"gh pr edit"*|*"gh pr comment"*|*"gh issue create"*|*"gh issue edit"*|*"gh issue comment"*) ;;
  *) exit 0 ;;
esac

pattern='co-authored-by:|generated with|🤖'

hit() { printf 'no-attribution: remove the AI attribution line (%s) and run the command again; the repo pushes none.\n' "$1" >&2; exit 2; }

if printf '%s\n' "$cmd" | grep -Eiq "$pattern"; then
  hit "in the command"
fi

# Files the command reads its message or body from.
for file in $(printf '%s\n' "$cmd" | grep -Eo '(-F|--file|--body-file)[ =]+[^ ;&|"'"'"']+' | sed -E 's/^(-F|--file|--body-file)[ =]+//'); do
  [ -f "$file" ] || continue
  if grep -Eiq "$pattern" "$file" 2>/dev/null; then
    hit "in $file"
  fi
done

exit 0
