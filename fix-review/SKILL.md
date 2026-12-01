---
name: fix-review
description: Wait for Greptile to review the current branch's GitHub PR, then triage every review comment, fix the ones worth fixing, and fix failing CI checks
---

# Fix PR Review Issues

**The repo's own instructions win.** Read its `CLAUDE.md` and `AGENTS.md` first, and where they differ from this skill, follow them. One exception: this skill never merges the PR, even where they say it does.

## Step 1: Find the PR for the current branch

```bash
gh pr view --json number,comments --jq '{number, comments}'
```

This automatically finds the PR associated with the current branch. If no PR exists, tell the user and stop.

## Step 1.5: Wait for Greptile's review

Greptile reviews almost every PR, usually 2–4 minutes after it opens, so an empty PR right after creation means "not reviewed yet". Run this before looking at any comments, on every pass:

```bash
n=$(gh pr view --json number --jq .number); end=$(( $(date +%s) + 900 ))
while :; do
  state=$(gh api "repos/{owner}/{repo}/issues/$n/comments?per_page=100" --jq '
    ([.[] | select(.body | startswith("@greptile")) | .created_at] | last // "") as $asked
    | [.[] | select(.user.login == "greptile-apps[bot]")] | last
    | if . == null or .updated_at < $asked or now - (.updated_at | fromdate) < 20 then "WAITING"
      elif .body | contains("<!-- greptile-status -->") then "SKIPPED"
      else "REVIEWED" end')
  case $state in REVIEWED|SKIPPED) break ;; esac
  if [ "$(date +%s)" -ge $end ]; then state=TIMED_OUT; break; fi
  sleep 20
done
echo "Greptile: $state"
```

It returns at once when the review is already in, and also waits out a requested re-review. A push alone does not make Greptile review again, so it never waits for one.

- **Claude Code session:** run it with `run_in_background: true`. You are woken when it exits; continue then. Until then the review is pending, so do not report a result.
- **One-shot run** (`claude -p`, `codex exec`, `outside-voice`, a subagent): run it in the foreground, because nothing wakes you. If your tool cuts it off, run it again until 15 minutes have passed in total, then treat it as `TIMED_OUT`.

| It prints | Do this |
|---|---|
| `REVIEWED` | Continue to Step 2. |
| `SKIPPED` | Greptile declined this PR. Continue to Step 2 for the other reviewers, and say Greptile skipped it. |
| `TIMED_OUT` | Handle whatever Step 2 finds, then stop, and report "Greptile has not reviewed after 15 minutes", never "no review comments". If you had asked for a re-review, say it is still pending; the old summary does not count as its result. |

## Step 2: Check for unresolved review feedback

Greptile/Claude review bots post feedback in TWO places, and you MUST check BOTH, plus CI (C). The most common failure mode of this skill is checking only (A), seeing nothing, and exiting while a P1/P2 sits unread in (B).

**(A) Unresolved inline review threads** (comments attached to specific diff lines):

```bash
gh api graphql -f query='
  query {
    repository(owner: "{owner}", name: "{repo}") {
      pullRequest(number: {number}) {
        reviewThreads(last: 100) {
          nodes {
            isResolved
            comments(first: 1) {
              nodes { body, author { login } }
            }
          }
        }
      }
    }
  }
' --jq '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved == false)'
```

**(B) Review-summary issue comments** — Greptile posts the summary, the `Confidence Score`, AND a `Comments Outside Diff` section as a regular issue comment on the PR (author `greptile-apps[bot]`). Items in that section never appear in `reviewThreads`, so (A) above will not surface them:

```bash
# Latest Greptile review summary on the PR
gh api repos/{owner}/{repo}/issues/{number}/comments \
  --jq '[.[] | select(.user.login == "greptile-apps[bot]")] | last | .body'
```

> **CRITICAL — Greptile edits the summary comment IN-PLACE.** There is only ever **one** `greptile-apps[bot]` summary comment per PR. On every re-review Greptile **rewrites that same comment** rather than posting a new one. Consequences:
> - **`created_at` never changes** — do NOT use it to judge freshness. A "stale-looking" `created_at` does NOT mean the review is old.
> - To tell whether the summary reflects your latest push, compare its `updated_at` against your last commit/push time, **and** check which commit SHA the body links to (`blob/<sha>`) against `git rev-parse HEAD`:
>   ```bash
>   gh api repos/{owner}/{repo}/issues/{number}/comments \
>     --jq '[.[] | select(.user.login == "greptile-apps[bot]")] | last | {updated: .updated_at}'
>   # Commit the current summary was generated against (compare to git rev-parse HEAD):
>   gh api repos/{owner}/{repo}/issues/{number}/comments \
>     --jq '[.[] | select(.user.login == "greptile-apps[bot]")] | last | .body' \
>     | grep -oE 'blob/[a-f0-9]{40}' | sort -u
>   ```
>   If the linked SHA ≠ current HEAD, the findings are about an earlier push. Step 1.5 has already waited for any re-review you requested, so act on this review and check each finding against the current code. If the linked SHA == HEAD, this body is authoritative for your latest code: act on whatever it still flags, and treat findings that reference an older SHA as already-addressed.

Get the `Confidence Score: N/5` line (used in the re-review step):

```bash
gh api repos/{owner}/{repo}/issues/{number}/comments \
  --jq '[.[] | select(.user.login == "greptile-apps[bot]")] | last | .body' \
  | grep -o 'Confidence Score: [0-9]/5'
```

Then **extract the `Comments Outside Diff` section mechanically — do NOT eyeball it.** It renders inside a *collapsed* `<details>` block buried in a long HTML body, so a visual scan misses it almost every time. This is the single most common way this skill fails. Run:

```bash
gh api repos/{owner}/{repo}/issues/{number}/comments \
  --jq '[.[] | select(.user.login == "greptile-apps[bot]")] | last | .body' \
  | sed -n '/Comments Outside Diff/,/<\/details>/p' \
  | sed 's/<[^>]*>//g' | grep -v '^[[:space:]]*$'
```

The first line printed is `Comments Outside Diff (N)`. If `N` > 0, every numbered item below it is a real issue (P1/P2/P3 badge, file path, line range) that **never** appears in `reviewThreads` — treat each exactly like an inline review comment and triage it. Run both commands again for `claude[bot]` (`select(.user.login == "claude[bot]")`).

**(C) Failing CI checks:**

```bash
gh pr checks {number} --json name,bucket,link --jq '.[] | select(.bucket != "pass" and .bucket != "skipping")'
```

`fail` is work for Step 4. Name any `cancel` or `pending` check in your report.

**Stop ONLY if (A) is empty, (C) lists no `fail`, AND the extraction command above prints `Comments Outside Diff (0)` or no section at all.** If you have not actually run the extraction command this pass, you are NOT done — never stop on a visual scan. If (A), (B) or (C) has work, proceed.

> Note: items from (B) have no individual comment ID and no review thread — the reaction/reply/resolve dance in Step 4 does not apply to them. Fix the ones triage says to fix, mention them in the commit message, and push. List each one you decline, with its reason, in your report.

## Step 3: Fetch review comments

Fetch the inline review comments from the PR:

```bash
# Get all reviews
gh api repos/{owner}/{repo}/pulls/{number}/reviews --jq '.[] | {id, state, user: .user.login}'

# For each review by claude[bot], get the comments
gh api repos/{owner}/{repo}/pulls/{number}/reviews/{review_id}/comments --jq '.[] | {id, path, line, body}'
```

Extract all FAIL and WARN items — each will reference:
- The comment ID (needed for acknowledging fixes)
- The check that failed
- Specific files and line numbers
- A description of the issue

## Step 4: Triage, then fix

Triage every issue first, under the **Review triage** rule in the global `CLAUDE.md` / `AGENTS.md`. The reviewer's P-label is input, not the verdict:

- **Fix it** when the failure is likely in normal use, or it loses or corrupts data, opens a security hole, or fails silently. Fix it in the simplest way that works.
- **Fix it** when the fix is small (a few lines; no new stored field, state flag, retry loop, background process or abstraction) and leaves the code no harder to follow.
- **Otherwise decline it.** **Ties go to simplicity:** when the edge case and the cost of the fix weigh roughly the same, decline. A declined finding is not a follow-up; do not open new work for it.

Work through each issue you are fixing, starting with FAILs:

1. Read the referenced file to understand the full context
2. Apply the fix following project conventions
3. Verify the fix builds, and that any test you changed passes
4. After fixing, acknowledge the review comment and resolve the thread:
   ```bash
   # Add a 👍 reaction
   gh api repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions -f content="+1"

   # Reply to the comment thread — see reply guidelines below
   gh api repos/{owner}/{repo}/pulls/{number}/comments/{comment_id}/replies -f body="Fixed"
   ```

   **Reply guidelines:**
   - If the fix was straightforward, reply "Fixed".
   - If there were multiple valid approaches (e.g., document vs. change behavior), briefly explain the choice: "Fixed — chose to document rather than change behavior because this is admin-only and hasVoted has no consumer."
   - If triage declined it, reply in one line saying why, e.g. "Won't fix — rare and fails loudly; not worth the added state." Then resolve the thread like any other, and list it under "declined" in your summary.

   **Note:** items from Step 2 (B) "Comments Outside Diff" have no comment ID and no review thread. Skip the reaction/reply/resolve calls for those — the fix itself plus the commit message is the acknowledgement.

5. After all comments are replied to, resolve the review threads:
   ```bash
   # Get all review thread IDs and their associated comment IDs
   gh api graphql -f query='
     query {
       repository(owner: "{owner}", name: "{repo}") {
         pullRequest(number: {number}) {
           reviewThreads(last: 100) {
             nodes {
               id
               isResolved
               comments(first: 1) {
                 nodes { databaseId }
               }
             }
           }
         }
       }
     }
   ' --jq '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved == false) | {id, commentId: .comments.nodes[0].databaseId}'

   # For each unresolved thread that matches a fixed comment, resolve it:
   gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: "{thread_id}"}) { thread { isResolved } } }'
   ```

**Failing CI checks are fixed, not triaged.** Read the log and fix the cause. If no code change can fix it (a missing secret, an outage), report it.

```bash
# {job_id} is the number after /job/ in the check's link; for a link without one, look where it points
gh run view --job {job_id} --log-failed   # wait for its whole run to finish first
```

## Step 5: Verify

After all fixes are applied, run the repo's formatter, linter, build and tests for **every part of the repo the fixes touched**. Use the commands its `CLAUDE.md` or `AGENTS.md` names; where they name none, use the ones in its CI workflows. Fix any failure before proceeding.

## Step 6: Commit and push

1. Commit the fixes with a clear message (e.g., `fix: address PR review comments`)
2. Push to the remote branch
3. Run (C) of Step 2 again. List what was fixed, what (if anything) was left for the user to decide, and any check that is not passing.

## Step 7: Request re-review, then RE-CHECK (do not stop here)

Check the Greptile score (e.g., "4/5", "3/5"). **Only trigger a re-review if the score is BELOW 4/5** (i.e. 3/5 or lower):

```bash
gh pr comment {number} --body "@greptile review this"
```

If the score is **4/5 or higher, do NOT trigger a re-review** — a 4/5 or 5/5 is good enough; stop after fixing/replying to the outstanding comments. (Still address any P1/P2 comments the 4/5 review raised before stopping; just don't ask Greptile to re-review afterward.)

**If you triggered a re-review, the skill is NOT complete.** Go back to Step 1.5, which waits until Greptile rewrites its summary comment after your request, then **re-run (A), (B) and (C) of Step 2 against that updated summary**, including the mechanical `Comments Outside Diff` extraction. Re-reviews routinely introduce NEW `Comments Outside Diff` items and inline threads that did not exist in the first review; a clean first pass does NOT imply a clean re-review. Keep looping (fix → re-review → Step 1.5) until a re-review returns no finding you have not already fixed or declined, or a score of 4/5 or higher with every finding answered, and (C) lists no `fail` you can fix. A declined finding that comes back is still declined: never request a re-review because of it. Only then is the skill done.
