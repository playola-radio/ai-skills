#!/usr/bin/env bash
set -euo pipefail

# Symlink every skill in this repo into ~/.claude/skills/ and ~/.codex/skills/
# so Claude Code and OpenAI Codex CLI see them globally across all repos and
# worktrees. Idempotent — safe to re-run.

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

CLAUDE_SKILLS="$HOME/.claude/skills"
CODEX_SKILLS="$HOME/.codex/skills"

mkdir -p "$CLAUDE_SKILLS" "$CODEX_SKILLS"

linked=0
skipped=0

for skill_dir in "$REPO_DIR"/*/; do
  skill_dir="${skill_dir%/}"
  name="$(basename "$skill_dir")"

  case "$name" in
    .git|node_modules|.github) continue ;;
  esac

  [ -f "$skill_dir/SKILL.md" ] || continue

  for target_root in "$CLAUDE_SKILLS" "$CODEX_SKILLS"; do
    target="$target_root/$name"

    if [ -L "$target" ]; then
      ln -sfn "$skill_dir" "$target"
      echo "  refreshed: $target"
      linked=$((linked + 1))
    elif [ -e "$target" ]; then
      echo "  SKIP (not a symlink): $target — rename or remove it manually"
      skipped=$((skipped + 1))
    else
      ln -s "$skill_dir" "$target"
      echo "  linked:    $target"
      linked=$((linked + 1))
    fi
  done
done

mkdir -p "$HOME/.local/bin"
tool_target="$HOME/.local/bin/outside-voice"
if [ -L "$tool_target" ]; then
  ln -sfn "$REPO_DIR/outside-voice/bin/outside-voice" "$tool_target"
  echo "  refreshed: $tool_target"
  linked=$((linked + 1))
elif [ -e "$tool_target" ]; then
  echo "  SKIP (not a symlink): $tool_target — rename or remove it manually"
  skipped=$((skipped + 1))
else
  ln -s "$REPO_DIR/outside-voice/bin/outside-voice" "$tool_target"
  echo "  linked:    $tool_target"
  linked=$((linked + 1))
fi

ov_config="${XDG_CONFIG_HOME:-$HOME/.config}/outside-voice.conf"
if [ ! -e "$ov_config" ]; then
  mkdir -p "$(dirname "$ov_config")"
  cp "$REPO_DIR/outside-voice/outside-voice.conf.example" "$ov_config"
  echo "  created:   $ov_config"
fi

# The guard is copied, not linked: a link would vanish whenever this checkout is
# on a branch without it, and Claude Code ignores a hook it cannot find.
guard="$HOME/.claude/hooks/destructive-guard"
settings="$HOME/.claude/settings.json"
mkdir -p "$HOME/.claude/hooks"
[ -e "$settings" ] || echo '{}' > "$settings"
updated="$(jq --arg guard "$guard" '.hooks.PreToolUse |=
  ((. // []) | map(.hooks |= map(select(.command != $guard)) | select(.hooks != []))
   + [{matcher: "Bash", hooks: [{type: "command", command: $guard, timeout: 10}]}])' "$settings")"
install -m 755 "$REPO_DIR/destructive-guard/destructive-guard" "$guard"
printf '%s\n' "$updated" > "$settings"
echo "  installed: $guard"

echo ""
echo "Done. $linked link(s) created/refreshed, $skipped skipped."
command -v jq >/dev/null 2>&1 || echo "Note: outside-voice requires jq (e.g. brew install jq)."
