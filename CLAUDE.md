# CLAUDE.md — Browser Broker

**Browser Broker** brokers access to a small, fixed set of browsers: it hands out **leases over
tabs**, queues callers when capacity is full, reclaims capacity from callers that die, and enforces a
capture policy on everything that comes back out. The command you type is `broker`.

Node · TypeScript · SQLite in a single file, reached with plain SQL rather than through an
object-relational mapper. **There is no long-lived process:** the service is spawned by its caller,
serves that session, and exits with it — so installation is the whole of deployment, and every fact
two callers share lives in the store. The one exception is opt-in: with `BROKER_SHARED_PROCESS=on`
one process serves every caller over a local pipe (`docs/plans/DECISIONS.md` §13u), so anything held
in memory there is shared between callers unless it is kept per caller. **Nothing is served over the
network:** the read-only operations view is a self-contained HTML file that a command generates and a person opens from disk, labelled
with the moment it describes (`docs/plans/DECISIONS.md` §13f).

**Every value the service reads is an environment variable with a working default**, so a fresh
install runs with nothing set; `.env.example` documents the whole set. The one exception is the list
of sites an attached browser may act on: it may also be kept in a file the environment names, read
afresh on each use, and the environment's own list is the floor when the file is missing or
unreadable. There is no settings table and no configuration surface to write either from.

Plans live in [`docs/plans/`](docs/plans/): `PLAN.md` (how it works), `SCHEMA.md` (tables, tools,
commands, configuration, guards), `DECISIONS.md` (why, including what was rejected),
`MILESTONES.md` (the work, as PR-sized pieces with prerequisites).

---

## ⚠️ This repository is PUBLIC

Anything committed here is world-readable **the moment it is pushed, and permanently** — deleting it
in a later commit does not remove it, because that commit is still in the history. Assume anything
that lands here has already been read and indexed.

### Scan every commit before making it

Read the staged diff — all of it, not just the files you think you touched — for:

| Category | What to look for |
|---|---|
| **Credentials** | Tokens, passwords, API keys, bearer tokens, session cookies, connection strings carrying a password, private keys, any real `.env` |
| **PII** | Real people's names, emails, phone numbers, addresses, OS usernames, account handles |
| **Local paths** | Anything absolute — a drive letter, a home directory, a mapped drive, a network share |
| **Private infrastructure** | Internal hostnames, LAN addresses, private URLs and dashboards, port mappings that reveal a real deployment |
| **Private project names** | Names of the owner's other repositories, self-hosted services, or automation tooling |
| **Browsing surface** | Real site hostnames, retailer or bank names, machine names, browser-profile directory paths — see the rule below, which is specific to this repository |

```bash
git diff --cached          # read it, all of it, before every commit
```

Treat a finding as a **stop**, not a note to fix later — with one narrow, named exception below. Do
not read that exception as licence to grade anything else in the table more gently; it applies to one
thing only.

The one exception is worker codenames. Before you write one in a file, commit message or pull request, read `docs/public-repo-writing.md`.

### The rule this repository needs more than most: no real browsing surface

This is a browser-automation codebase. It accretes example URLs, example logins and example profile
directories by its nature, and each one is a fact about somebody's real life: where they shop, where
they bank, what their machine is called, which account is signed in. So:

- **Example URLs are `example.com` and friends**, or a loopback address with a port. Never a real
  site, however innocuous it looks.
- **Never a retailer, bank, employer or service name** in a fixture, a test, a docstring or a doc,
  even as a plausible-sounding illustration. "a shopping site", "a bank", "an authenticated site".
- **Never a machine name or a profile directory path.** Profile locations are configuration; docs
  refer to *"the configured profile directory"*, and `.env.example` carries the key with a
  placeholder.
- **Matched as shapes, never as a denylist.** Writing the real names into a check so they can be
  grepped for publishes exactly what the rule exists to keep out.

### Writing rules that keep it clean

- **Refer to people by role, never by name** — "the owner", "the operator", "a second caller".
  Identifiers in docs and fixtures are placeholders (`agent-a`, `session-b`), never real ones.
- **No absolute paths.** Not in code, not in docs, not in compose files. Anything machine-specific is
  a setting; `.env.example` carries the *key* with a placeholder value, never a real one.
- **Name no private services.** Refer to them by what they are — "the database host", "the chat
  channel", "the work tracker" — not by a product name or a deployment's own name for them.
- **Generic examples only.** Example machine names, areas and repository names in docs are invented
  (`web`, `infra`, `desktop`), never copied from a real installation.
- **Never write a denylist of the real values into this repository.** Listing the actual names,
  hosts or usernames "so they can be grepped for" publishes precisely what the rule keeps out. Scan
  by category, using judgement.
- Before you write any sentence that compares this application with something else or with an earlier state of itself, read `docs/public-repo-writing.md`: nothing is described by what it succeeds.

### The check that enforces the last two rules

```bash
npm run check:external-refs     # every tracked file; runs in CI on every pull request
```

<!-- external-ref-ok-next-line: naming the shapes it matches is the documentation; they are grammar, not real values -->
It matches **pattern shapes** — `today's`, `the old …`, `replaces`, `port of`, an absolute path, a
private address literal, a URL whose host is not one this repository is allowed to name — and
deliberately **never a list of the real values**, per the rule above.

Before you trust a green run or waive a match, read `docs/external-refs-check.md`.

### If something sensitive is committed

1. **Do not** just delete it in a follow-up commit — the history still has it.
2. Rewrite the history and force-push.
3. **If it was a credential, rotate it.** Assume it is already compromised; rewriting history does
   not un-publish it.
4. Say so plainly to the owner rather than quietly fixing it.

---

## Testing is a core tenet

**Every feature ships with extensive tests.** Not a smoke test — tests that would actually fail if
the behaviour regressed. A pull request that adds behaviour and no tests is incomplete, and "it's
covered by the integration tests" is not an answer when those do not exist yet.

- **Setup work is the exception, and only setup work.** Scaffolding, config, CI wiring and deployment
  plumbing are proved by the pipeline running. Everything after that needs tests.
- **Prefer many small pull requests, each fully tested, over one large one tested at the end.** A
  single guard is a perfectly good pull request: the guard, plus the tests proving it both allows
  what it should and **refuses what it shouldn't**. The refusals are the point — a guard that never
  refuses anything passes a happy-path suite and protects nothing.
- **Test the error paths and the boundaries**, not just the success case: the rejection message, the
  missing required field, the concurrent claim, the state that should not be reachable.
- **Integration and end-to-end tests come once the surface exists**, not before. Unit tests are not a
  placeholder for them; both are wanted.

If a change is genuinely untestable, say why in the pull request rather than skipping quietly.

Before you write a rejection test or a gating script, read `docs/testing.md`.

---

## Standing authorisation — keep the queue moving

**Merging is pre-authorised. Do not stop to ask.** Once a change has been through review and its
checks are green, merge it, and then **immediately start the work that merge just unblocked** — look
up which rows in `MILESTONES.md` have all their prerequisites met, and dispatch them.

A merge is not the end of a piece of work; **it is the event that releases the next one.** Waiting to
be told to continue wastes the entire reason the dependency graph exists.

Two things this authorisation does **not** cover, because they are not merges:

- Anything **outward-facing or hard to reverse** beyond the merge itself — deleting or renaming the
  repository, rewriting published history, changing who can access it.
- **Skipping the review.** Review is the gate this authorisation is conditional on. A green merge
  button is not a review, and neither is having written the code yourself in the same session.

If review finds something genuinely blocking, fix it and re-review — do not merge and file a
follow-up.

Before you open, rebase or merge a pull request, read `docs/pull-requests.md` (watch its CI; rebase onto current `main`, never merge it in; branch from `main` only).

### Do not pull the ground out from under a running crew

**A worktree belongs to the agent working in it until that agent has reported.** Do not
`git worktree remove` it, push to its branch, or merge its pull request while it is still live — it
will keep working against a directory deleted out from under it, and it cannot tell your
interference apart from a rogue process.

Clean up worktrees only after the agent that owns one has finished. If you must take over a branch
mid-flight, expect that agent's report to be confused about what happened, and say plainly it was
you.

---

## Working in this repo

- **`main` is protected.** Linear history, no force-pushes, no deletions, every change arrives by
  pull request with conversation resolution required. Zero approvals are *required* — the platform
  blocks self-approval and everything here is authored under one account — so **review is a process
  gate we keep ourselves, not one the platform enforces.** Do not skip it because the merge button is
  green.
- **One pull request is one piece of work**, from `MILESTONES.md`. Build it in a worktree on its own
  branch.
- **A row is available to pick up when everything in its `Needs` column is merged.** That rule is
  what makes the milestone list a work queue instead of a wish list, and it is what lets you compute
  your next job without asking anyone.
- **Migrations are additive.** The schema is a version stepper the service applies to its own store
  on every spawn, so there is no deployment moment at which anyone runs one by hand. The first step
  lands the whole schema; change it by adding a step with an `ALTER`, never by editing a step that has
  already been applied. A step that has run somewhere is history, and editing history means two
  installations reporting the same version with different schemas — a difference nothing will report
  until something breaks far away from the cause.
- **Every adapter is a thin shell over a service call.** No adapter may reach the database or a guard
  directly — it resolves its input, calls one service operation, and shapes the result for its
  transport. Every rule that decides whether an operation is allowed lives in the service layer, or
  it holds on one transport and not the others. Read this before writing an adapter, not after a
  failing lint.

## Commits

Conventional-commit prefixes (`feat:`, `fix:`, `docs:`, `chore:`, `test:`, `ci:`). Say what changed
and why; the diff already says how.
