**Exception: agent and crew codenames.** A worker instance's working codename — an internal identity
assigned to a process, never a real person, host, credential or product — is **shorthand, not a
secret**. It identifies no one and exposes nothing, so it does not belong in the same severity as the
rest of that table.

- **In commit messages and pull-request bodies, a codename is fine.** Narrating who built, reviewed
  or fixed something by its working name is not a finding and does not need amending or a rebase.
- **In tracked files, prefer role over name** — "the review found", "an earlier pass fixed" — because
  a file is read long after a codename means anything to anyone. A surviving instance is a **note**,
  worth clearing next time that file is already open, not a blocker on its own.
- **Everything else in the table is unchanged.** Credentials, PII, paths, hosts and every other
  private project name remain an unqualified stop.

<!-- external-ref-ok-next-line: this rule has to quote the phrasing it forbids in order to state it -->
- **Nothing is described by what it succeeds.** No predecessor, no prior state, no "replaces X", no
  setup the reader is assumed to already run. Everything here reads as an application built from
  scratch, because that is the only version a reader of a public repository can verify. Where a
  decision's reasoning genuinely was *"because the other thing did X"*, rewrite it to the underlying
  principle. That is almost always the better sentence, and it survives the other thing changing:

  | Not this | This |
  |---|---|
  | "it stops the process explosion we had" | "process count is bounded by configuration, not by the number of connected clients" |
  | "the shared login kept getting destroyed" | "a shared authenticated profile must not be destroyable by any single client's action" |
  | "replaces the per-client guard scripts" | "rules enforced in one service layer cannot drift the way per-client scripts do" | <!-- external-ref-ok: this row has to quote the phrasing it forbids in order to teach it -->
  | "it kept getting blocked by whatever else was running" | "the service must be startable on a host where unrelated browsers are already running" |
