### Never leave a pull request unwatched

**When you open one, immediately start something that waits on its CI** — a backgrounded
`gh pr checks <n> --watch` with a timeout, so it returns either when the checks finish or when the
timeout expires, whichever comes first. Then act on the result.

Without it, branches get opened and quietly forgotten: the work is done, the checks went green, and
nothing merges because everyone moved on. **A pull request nobody is waiting on is indistinguishable
from one that failed.**

### Green is not the same as right

When several pull requests solve the same problem, **do not merge whichever went green first.** A
change that does less will often pass more easily — precisely because it left something stale behind.
Compare what they actually do, and prefer the one that finishes the job even if it needs a fix first.

The shape to watch for: two changes bump a dependency and pass; a third does the full migration,
including the companion tooling that has to move with it, and fails on a formatting nit. Merging on
green picks one of the first two and leaves the mismatch buried.

### Your pull request must be mergeable into `main` as it is *now*, not as it was when you branched

Required checks on `main` are **strict**: a branch has to be up to date with `main` before it can
merge. Passing checks is not enough — a green pull request that is `BEHIND` still cannot go in.

**Several agents usually work in parallel here, so `main` moves while you work.** Assume it will.
Your job is not finished when your change works; it is finished when your change works **on top of
current `main`**.

```bash
git fetch origin
git rebase origin/main          # force-pushing your own feature branch is fine — only main is protected
```

- **Rebase, never merge.** `main` requires linear history, so a merge commit cannot land.
- **Expect conflicts in shared files.** The package manifest, the lockfile and config files are the
  usual casualties, because dependency and tooling changes touch them constantly. Take `main`'s
  version of anything you did not deliberately change, then re-apply only your own additions on top.
  **Never revert someone else's landed change to resolve a conflict** — if `main` upgraded a
  dependency, keep the upgrade.
- **For a lockfile, regenerate rather than hand-merge.** Run the install again after the rebase; a
  hand-resolved lockfile is unreliable.
- **Re-run the full verification after rebasing, not just before.** You are now on code you have
  never tested against, and a rebase that quietly breaks the build is worse than being behind because
  it looks finished.
- **If `main` moves again while you wait on review, rebase again.** Being current is a state you
  hold, not a step you complete.

### Branch from `main`, never from another pull request's branch

CI's `pull_request` trigger filters on `branches: [main]`, so a pull request opened against a branch
that is itself not `main` matches no event and runs **zero** checks — and no runs at all reads as
quiet, not red, which is easy to miss when several agents are working in parallel. **No checks is not
the same claim as checks passed.**

There is a sharp corollary worth knowing before it bites: merging a parent pull request with
`--delete-branch` **auto-closes anything still open against that branch**, and reopening or
retargeting the closed one does not recover it — the only way out is a fresh pull request from the
same unchanged branch against `main`. Do not rebase onto `main` hoping to recover it either: an
approval is granted against a specific set of commit shas, and a rebase mints a fresh set, so a
rebase always needs a fresh approval to match.
