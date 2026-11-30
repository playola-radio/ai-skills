"""Run with: python3 destructive-guard/test/test_destructive_guard.py

Commands here are only ever passed to the guard as text. None of them is run.
"""

import json
import os
import shutil
import subprocess
import tempfile
import unittest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
GUARD = os.path.join(REPO, "destructive-guard", "destructive-guard")
HOME = "/Users/someone"
PROJECT = HOME + "/conductor/workspaces/app/tokyo"


def run(command, cwd=PROJECT):
    payload = {"tool_name": "Bash", "cwd": cwd, "tool_input": {"command": command}}
    return subprocess.run(
        [GUARD],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        env={**os.environ, "HOME": HOME},
    )


class Guard(unittest.TestCase):
    def check(self, verdict, commands, cwd=PROJECT):
        for command in commands:
            with self.subTest(command=command):
                result = run(command, cwd)
                self.assertEqual(result.returncode, 0, result.stderr)
                denied = "deny" in result.stdout
                self.assertEqual("deny" if denied else "allow", verdict)

    def test_denies_recursive_delete_of_irreplaceable_folders(self):
        self.check(
            "deny",
            [
                "rm -rf /",
                "rm -rf /*",
                "rm -fr ~",
                "rm -rf -- ~",
                'rm -r -f "$HOME"',
                "rm -R ${HOME}/Documents",
                "rm --recursive ~/.ssh",
                "rm -rf ~/library",
                "rm -rf /etc/",
                "rm -rf ~/playola",
                "rm -rf ~/playola/marge-bot",
                "rm -rf ~/conductor/workspaces",
                "rm -rf ~/conductor/workspaces/app",
                "rm -rf ../../app",
                "rm -rf build ~",
                "cd ~ && rm -rf *",
                "sudo rm -rf /",
                "sudo -u root rm -rf /",
                "env FOO=1 rm -rf ~",
                "FOO=1 /bin/rm -rf ~",
                "command rm -rf ~",
                "\\rm -rf ~",
                "bash -lc 'cd /tmp && rm -rf ~'",
                "# don't panic\nrm -rf ~",
                "true && rm \\\n  -rf ~",
                "if true; then rm -rf ~; fi",
                "(rm -rf ~)",
                "! rm -rf ~",
                "cat <<EOF\nhello\nEOF\nrm -rf ~",
                "rm 2>/dev/null -rf ~",
                "rm -rf ~/*/",
                "bash -euo pipefail -c 'rm -rf ~'",
                "echo $((1 << 4))\nrm -rf ~",
                "cd ~ && (cd /tmp && ls) && rm -rf *",
            ],
        )

    def test_allows_everyday_deletes(self):
        self.check(
            "allow",
            [
                "rm -rf node_modules dist",
                "rm -rf ./*",
                "rm -rf /tmp/scratch",
                'rm -rf "$TMP"',
                "rm ~/notes.txt",
                "rm -rf ~/playola/marge-bot/build",
                "rm -rf ~/conductor/workspaces/app/tokyo",
                "rm -rf ~/Documents/old-drafts",
                'cd "$DIR" && rm -rf *',
                "cd ~/playola && rm -rf /tmp/scratch 2>/dev/null",
                "(cd ~/playola/other && git status) && rm -rf ./*",
                "cd ~/playola && cd - && rm -rf *",
            ],
        )

    def test_denies_rewriting_or_deleting_a_shared_branch(self):
        self.check(
            "deny",
            [
                "git push --force origin main",
                "git push -fu origin master",
                "git push origin +main",
                "git push origin +HEAD:refs/heads/develop",
                "git push --force-with-lease origin main",
                "git push --force-with-lease=main origin feature:main",
                "git push origin --delete develop",
                "git push -d origin main",
                "git push origin :main",
                "git -C ~/x -c a=b push -f origin main",
                "git push --mirror",
                "git push --force --all",
                "git push -o ci.skip -f origin main",
            ],
        )

    def test_allows_normal_pushes(self):
        self.check(
            "allow",
            [
                "git push origin main",
                "git push --force-with-lease origin my-feature",
                "git push origin --delete my-feature",
                "git push -f origin main-nav-fix",
                "git push -f origin main:my-feature",
                "git log --grep push -f main",
            ],
        )

    def test_force_push_without_a_branch_uses_the_current_branch(self):
        repo = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, repo)
        subprocess.run(["git", "init", "-q", "-b", "develop", repo], check=True)
        self.check("deny", ["git push -f", "git push -f origin HEAD", "git push -f origin 2>&1"], cwd=repo)
        self.check("deny", [f"cd {repo} && git push -f", f"git -C {repo} push -f"])
        subprocess.run(
            ["git", "-C", repo, "symbolic-ref", "HEAD", "refs/heads/mine"], check=True
        )
        self.check("allow", ["git push -f", "git push -f origin HEAD"], cwd=repo)

    def test_denies_wiping_a_disk(self):
        self.check(
            "deny",
            [
                "dd if=/dev/zero of=/dev/disk2",
                "mkfs.ext4 /dev/sda1",
                "newfs_apfs disk2",
                "diskutil eraseDisk JHFS+ X disk2",
                "cat image > /dev/disk2",
                "git show x:image > /dev/disk2",
            ],
        )

    def test_allows_harmless_device_use(self):
        self.check(
            "allow",
            [
                "dd if=/dev/zero of=/dev/null count=1",
                "dd if=/dev/zero of=./file",
                "diskutil list",
                "ls > /dev/null 2>&1",
            ],
        )

    def test_denies_wiping_every_docker_volume(self):
        self.check(
            "deny",
            [
                "docker volume prune -f",
                "docker system prune -af --volumes",
                "docker --context colima volume prune",
            ],
        )

    def test_allows_targeted_docker_cleanup(self):
        self.check(
            "allow",
            ["docker volume rm app_test", "docker system prune -f", "docker compose down -v"],
        )

    def test_text_that_mentions_a_command_is_not_a_command(self):
        self.check(
            "allow",
            [
                'git commit -m "stop rm -rf ~ from running"',
                "git commit -F - <<'EOF'\nrm -rf ~\nEOF",
                "git commit -F - <<'PR-BODY'\nrm -rf ~\nPR-BODY",
                "git commit -F - <<\\EOF\nrm -rf ~\nEOF",
                'gh pr create --title "bash fix" --body "$(cat <<EOF\nrm -rf ~\nEOF\n)"',
                "echo 'cat image > /dev/disk2'",
                "gh pr create --body 'git push -f origin main'",
                "echo rm -rf /",
                "cat > notes.md <<-EOF\n\tgit push -f origin main\n\tEOF",
                "ls # rm -rf ~",
            ],
        )

    def test_denial_tells_the_agent_to_hand_over_to_the_user(self):
        output = json.loads(run("rm -rf ~").stdout)["hookSpecificOutput"]
        self.assertEqual(output["hookEventName"], "PreToolUse")
        self.assertEqual(output["permissionDecision"], "deny")
        self.assertIn("ask the user to run it", output["permissionDecisionReason"])

    def test_unreadable_input_is_reported_without_blocking_the_command(self):
        result = subprocess.run([GUARD], input="nope", capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("destructive-guard", result.stderr)


class Install(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home)
        os.makedirs(self.home + "/.claude")
        self.settings = self.home + "/.claude/settings.json"
        self.hook = self.home + "/.claude/hooks/destructive-guard"

    def script(self, name):
        return subprocess.run(
            [os.path.join(REPO, name)],
            capture_output=True,
            text=True,
            env={**os.environ, "HOME": self.home, "XDG_CONFIG_HOME": self.home + "/.config"},
        )

    def read(self):
        with open(self.settings) as f:
            return json.load(f)

    def write(self, text):
        with open(self.settings, "w") as f:
            f.write(text)

    def test_install_twice_registers_one_hook_and_keeps_other_settings(self):
        other = {"matcher": "Bash", "hooks": [{"type": "command", "command": "other"}]}
        self.write(json.dumps({"model": "x", "hooks": {"PreToolUse": [other]}}))
        for _ in range(2):
            result = self.script("install.sh")
            self.assertEqual(result.returncode, 0, result.stderr)
        mine = {
            "matcher": "Bash",
            "hooks": [{"type": "command", "command": self.hook, "timeout": 10}],
        }
        self.assertEqual(
            self.read(), {"model": "x", "hooks": {"PreToolUse": [other, mine]}}
        )
        self.assertFalse(os.path.islink(self.hook))
        self.assertTrue(os.access(self.hook, os.X_OK))

    def test_install_without_a_settings_file_creates_one(self):
        self.assertEqual(self.script("install.sh").returncode, 0)
        self.assertEqual(len(self.read()["hooks"]["PreToolUse"]), 1)

    def test_install_fails_and_leaves_unreadable_settings_alone(self):
        self.write("{broken")
        self.assertNotEqual(self.script("install.sh").returncode, 0)
        with open(self.settings) as f:
            self.assertEqual(f.read(), "{broken")

    def test_uninstall_removes_only_the_guard(self):
        other = {"matcher": "Bash", "hooks": [{"type": "command", "command": "other"}]}
        shared = {**other, "hooks": other["hooks"] + [{"type": "command", "command": self.hook}]}
        self.script("install.sh")
        self.write(json.dumps({"hooks": {"PreToolUse": [shared]}}))
        self.assertEqual(self.script("uninstall.sh").returncode, 0)
        self.assertEqual(self.read(), {"hooks": {"PreToolUse": [other]}})
        self.assertFalse(os.path.exists(self.hook))


if __name__ == "__main__":
    unittest.main()
