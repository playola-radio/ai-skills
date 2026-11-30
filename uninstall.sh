#!/usr/bin/env bash
set -euo pipefail

# Remove symlinks pointing into this repo from ~/.claude/skills/ and
# ~/.codex/skills/. Leaves real files and unrelated symlinks alone.

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

removed=0

for target_root in "$HOME/.claude/skills" "$HOME/.codex/skills"; do
  [ -d "$target_root" ] || continue

  for link in "$target_root"/*; do
    [ -L "$link" ] || continue

    target="$(readlink "$link")"
    case "$target" in
      "$REPO_DIR"/*)
        rm "$link"
        echo "  removed: $link"
        removed=$((removed + 1))
        ;;
    esac
  done
done

for tool_name in outside-voice factory; do
  tool_target="$HOME/.local/bin/$tool_name"
  if [ -L "$tool_target" ]; then
    target="$(readlink "$tool_target")"
    case "$target" in
      "$REPO_DIR"/*)
        rm "$tool_target"
        echo "  removed: $tool_target"
        removed=$((removed + 1))
        ;;
    esac
  fi
done

guard="$HOME/.claude/hooks/destructive-guard"
settings="$HOME/.claude/settings.json"
if [ -e "$guard" ]; then
  updated="$(jq --arg guard "$guard" '.hooks.PreToolUse |=
    ((. // []) | map(.hooks |= map(select(.command != $guard)) | select(.hooks != [])))' "$settings")"
  printf '%s\n' "$updated" > "$settings"
  rm "$guard"
  echo "  removed: $guard"
fi

echo ""
echo "Done. $removed symlink(s) removed."
