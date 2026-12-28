import assert from 'node:assert/strict';
import test from 'node:test';

import type { Database } from 'better-sqlite3';

import { claimInput, withBroker } from '../helpers/broker.ts';
import { seedClaim } from '../helpers/leases.ts';

/**
 * The note on a granted claim, when the browser it was granted on is carrying
 * a backlog of tabs stranded mid-close (§2.4b, the tab lifecycle).
 *
 * ── The incident these tests are written from ───────────────────────────
 *
 * Six callers were killed mid-lease over several hours, each holding a tab
 * and none releasing. Twenty-nine tab rows were left waiting on a close
 * nobody was coming to answer. **Five consecutive claims were then granted**
 * on that browser, and every subsequent page call failed with the browser
 * reporting itself closed. `broker doctor` had the whole story and named it
 * in one call — but a caller has no reason to run `doctor` while its claims
 * are succeeding, so five round trips were spent misdiagnosing it as a login
 * problem.
 *
 * The information existed and was not where the caller was looking. These
 * tests assert it is now on the response the caller is already reading.
 */

/**
 * A tab row stranded at `closing`, older than any lease may go without
 * contact.
 *
 * Written directly rather than through an operation on purpose: the state
 * this describes is produced by a caller *dying*, which no operation
 * performs. The schema's own constraints still apply — the composite foreign
 * key means the browser here cannot disagree with its lease's.
 *
 * The provenance defaults are the shape the backlog was reported with before
 * the close answer was ever written back: `close_attempts` at zero, because
 * no code path had incremented it, and `close_failed` at zero with it. The
 * options say which population a test means — never attempted, tried and
 * refused, or tried without a refusal recorded.
 */
function seedStrandedTab(
  db: Database,
  browserId: 'regular' | 'private',
  ageSeconds: number,
  provenance: { closeFailed?: boolean; closeAttempts?: number } = {},
): void {
  const lease = seedClaim(db, { browserId, state: 'expired' });
  const at = new Date(Date.now() - ageSeconds * 1000).toISOString();
  db.prepare(
    `INSERT INTO tabs (id, claim_id, browser_id, driver_tab_id, state, opened_at, created_at, updated_at, close_failed, close_attempts)
     VALUES (?, ?, ?, ?, 'closing', ?, ?, ?, ?, ?)`,
  ).run(
    `tab-${Math.random().toString(36).slice(2)}`,
    lease.claimId,
    browserId,
    `driver-${Math.random().toString(36).slice(2)}`,
    at,
    at,
    at,
    provenance.closeFailed === true ? 1 : 0,
    provenance.closeAttempts ?? 0,
  );
}

test('A GRANTED CLAIM CARRIES THE BACKLOG NOTE — the five grants that could not be used', async () => {
  await withBroker(async ({ broker, store, environment }) => {
    // Older than the lease lifetime, which is the boundary `doctor` already
    // uses to separate "a close is in flight" from "a close is never
    // happening". A row inside that window is a healthy release.
    const stale = environment.leaseSeconds + 60;
    for (let index = 0; index < 3; index += 1) {
      seedStrandedTab(store.db, 'regular', stale);
    }

    const result = await broker.claim(claimInput({ browser: 'regular' }));

    // The grant is real. This is a note on a grant and not a refusal: the
    // lease is active and the tab row exists, so refusing would tell a caller
    // to retry a decision that is already committed.
    assert.equal(result.outcome, 'granted');
    assert.ok(result.key.length > 0, 'the lease was genuinely granted');

    assert.ok(result.strandedBacklog !== undefined, 'the backlog was not reported on the grant');
    assert.equal(result.strandedBacklog.stranded, 3);
    // The count, so a caller can tell 3 from 29.
    assert.match(result.strandedBacklog.note, /3 tab/u);
    // The browser, named, so the remedy can be run as typed.
    assert.match(result.strandedBacklog.note, /regular/u);
    // The remedy. A note naming a problem without naming what to do about it
    // has moved the work rather than done it.
    assert.match(result.strandedBacklog.note, /broker reconcile regular/u);
  });
});

test('on the MCP adapter, the remedy code span is a bare runnable command with no prose inside it', async () => {
  // Regression for the defect: `broker reconcile regular, from a shell` was
  // rendered as one code span, which is not a runnable command — copying it
  // verbatim is a shell syntax error. The command must always be bare; any
  // adapter-specific hint belongs outside the backticks.
  await withBroker(
    async ({ broker, store, environment }) => {
      seedStrandedTab(store.db, 'regular', environment.leaseSeconds + 60);

      const result = await broker.claim(claimInput({ browser: 'regular' }));
      assert.equal(result.outcome, 'granted');
      assert.ok(result.strandedBacklog !== undefined, 'the backlog was not reported');

      const note = result.strandedBacklog.note;
      // The code span itself contains no comma and no English clause.
      const codeSpans = [...note.matchAll(/`([^`]*)`/gu)].map((match) => match[1] ?? '');
      assert.ok(codeSpans.includes('broker reconcile regular'), `no bare command in: ${note}`);
      for (const span of codeSpans) {
        assert.doesNotMatch(span, /,| from | ask /u, `prose leaked inside a code span: ${span}`);
      }

      // An MCP caller has no shell, so the note must say so honestly rather
      // than instructing the caller to run the command itself.
      assert.match(note, /no MCP remedy/u);
      assert.match(note, /ask an operator/u);
    },
    { adapter: 'tool-http' },
  );
});

test('a claim on a healthy browser carries no note at all', async () => {
  // The negative control, and the assertion that stops the note being
  // unconditional. Absent rather than zero-valued, so the field's presence is
  // itself the signal — the convention `notDrivenReason` follows.
  await withBroker(async ({ broker }) => {
    const result = await broker.claim(claimInput({ browser: 'regular' }));

    assert.equal(result.outcome, 'granted');
    assert.equal(
      result.strandedBacklog,
      undefined,
      'a healthy browser must not carry a backlog note',
    );
  });
});

test('a close still inside its round trip is not counted as stranded', async () => {
  // The threshold, asserted from the side that would make it noise. A tab
  // moved to `closing` a moment ago is a healthy release in flight; counting
  // it would make every ordinary release look like a fault, and a note that
  // fires on healthy state is one callers learn to ignore.
  await withBroker(async ({ broker, store, environment }) => {
    seedStrandedTab(store.db, 'regular', Math.max(1, Math.floor(environment.leaseSeconds / 2)));

    const result = await broker.claim(claimInput({ browser: 'regular' }));

    assert.equal(result.outcome, 'granted');
    assert.equal(
      result.strandedBacklog,
      undefined,
      'a close inside the lease window is in flight, not stranded',
    );
  });
});

test('the note counts only the browser being claimed, not the whole store', async () => {
  // The fixture makes right and wrong differ in *what* is counted rather than
  // in whether anything is counted: a backlog on each browser, of different
  // sizes. A note reporting the store-wide total would say 5 here, and a
  // caller acting on it would reconcile a browser that did not need it.
  await withBroker(async ({ broker, store, environment }) => {
    const stale = environment.leaseSeconds + 60;
    seedStrandedTab(store.db, 'regular', stale);
    seedStrandedTab(store.db, 'regular', stale);
    seedStrandedTab(store.db, 'private', stale);
    seedStrandedTab(store.db, 'private', stale);
    seedStrandedTab(store.db, 'private', stale);

    const result = await broker.claim(claimInput({ browser: 'regular' }));

    assert.equal(result.outcome, 'granted');
    assert.ok(result.strandedBacklog !== undefined, 'the backlog was not reported');
    assert.equal(result.strandedBacklog.stranded, 2, 'only the claimed browser backlog is counted');
    assert.match(result.strandedBacklog.note, /2 tab/u);
    assert.doesNotMatch(result.strandedBacklog.note, /private/u);
  });
});

test('the note that fired is recorded in the ledger, not only told to the caller', async () => {
  // Each occurrence resolves itself invisibly once the caller acts on it,
  // which is exactly why it is recorded: without a row there is no way to
  // learn that granting into a browser with a backlog has become common, and
  // *common* is the signal that something upstream is killing callers
  // mid-lease. The nudge sets this precedent — the advice is advice, the row
  // is the evidence.
  await withBroker(async ({ broker, store, environment, readCommitted }) => {
    seedStrandedTab(store.db, 'regular', environment.leaseSeconds + 60);

    const result = await broker.claim(claimInput({ browser: 'regular' }));
    assert.equal(result.outcome, 'granted');

    // Read on the second, read-only connection: what committed, not what the
    // writing handle can see.
    const rows = readCommitted<{ detail: string }>(
      "SELECT detail FROM events WHERE kind = 'claim_granted'",
    );
    const notes = rows.filter((row) => row.detail.includes('stranded_backlog'));
    assert.equal(notes.length, 1, 'the note that fired left exactly one row');
    assert.match(notes[0]?.detail ?? '', /"stranded":1/u);
  });
});

/**
 * ══════════════════════════════════════════════════════════════════════════
 * THE WORDING FOLLOWS THE EVIDENCE — THE SAME SPLIT DOCTOR MAKES
 * ══════════════════════════════════════════════════════════════════════════
 *
 * The note above was written when one count carried one wording, and the
 * confident claim came with it: this browser may be unable to serve the lease,
 * a page call may report it closed. That claim is supported by a row a browser
 * was **asked about and refused** — `close_failed = 1` is that browser's
 * answer that the page is still there — and unsupported by a row no close was
 * ever attempted against, where the store knows only that a record is
 * unsettled. Rows of that shape are often ones written before a close's answer
 * was recorded at all, so nothing ever came back to settle them: a permanent
 * floor that is residue, not a browser in trouble. Asserting the confident
 * claim about them is how a caller gets sent hunting pages that were never
 * established to exist — the overstatement the doctor check's severity split
 * removes, here on the second surface. The two surfaces read the same query,
 * so they cannot disagree about the same rows.
 */

test('rows a browser was asked about and refused keep the confident wording', async () => {
  await withBroker(async ({ broker, store, environment }) => {
    const stale = environment.leaseSeconds + 60;
    for (let index = 0; index < 2; index += 1) {
      seedStrandedTab(store.db, 'regular', stale, { closeFailed: true, closeAttempts: 1 });
    }

    const result = await broker.claim(claimInput({ browser: 'regular' }));
    assert.equal(result.outcome, 'granted');
    assert.ok(result.strandedBacklog !== undefined, 'the backlog was not reported');
    assert.equal(result.strandedBacklog.stranded, 2);

    // The escalating count is the asked-and-refused population, and the
    // confident claim is correct for it: the browser answered that the pages
    // are still there.
    assert.match(
      result.strandedBacklog.note,
      /2 tab\(s\) on regular were asked to close and did not/u,
    );
    assert.match(result.strandedBacklog.note, /probably still open/u);
    assert.match(result.strandedBacklog.note, /unable to serve/u);
    assert.match(result.strandedBacklog.note, /broker reconcile regular/u);
    // No remainder sentence when the refused population is the whole backlog.
    assert.doesNotMatch(result.strandedBacklog.note, /further/u);
  });
});

test('rows no close was ever attempted get the records-not-pages wording', async () => {
  await withBroker(async ({ broker, store, environment }) => {
    const stale = environment.leaseSeconds + 60;
    for (let index = 0; index < 3; index += 1) {
      // The default provenance: never attempted, which is the shape residue
      // from before a close's answer was recorded at all has.
      seedStrandedTab(store.db, 'regular', stale);
    }

    const result = await broker.claim(claimInput({ browser: 'regular' }));
    assert.equal(result.outcome, 'granted');
    assert.ok(result.strandedBacklog !== undefined, 'the backlog was not reported');
    assert.equal(result.strandedBacklog.stranded, 3);

    // What the rows are: records whose subject has never been examined.
    assert.match(result.strandedBacklog.note, /3 tab\(s\) on regular hold records/u);
    assert.match(result.strandedBacklog.note, /records, not pages/u);
    assert.match(result.strandedBacklog.note, /has not been established/u);
    // The confident claim is absent — the store cannot prove it for these,
    // and a note that asserted it would be the overstatement being removed.
    assert.doesNotMatch(result.strandedBacklog.note, /probably still open/u);
    assert.doesNotMatch(result.strandedBacklog.note, /unable to serve/u);
    // Still remedied: `unknown` is not `ok`, and there is something to do.
    assert.match(result.strandedBacklog.note, /broker reconcile regular/u);
  });
});

test('a mixed backlog names each population, and the parts add up to the total', async () => {
  await withBroker(async ({ broker, store, environment }) => {
    const stale = environment.leaseSeconds + 60;
    seedStrandedTab(store.db, 'regular', stale, { closeFailed: true, closeAttempts: 1 });
    seedStrandedTab(store.db, 'regular', stale);
    seedStrandedTab(store.db, 'regular', stale);

    const result = await broker.claim(claimInput({ browser: 'regular' }));
    assert.equal(result.outcome, 'granted');
    assert.ok(result.strandedBacklog !== undefined, 'the backlog was not reported');
    assert.equal(result.strandedBacklog.stranded, 3);

    // The escalating count is the asked-and-refused one, NOT the total — a
    // headline of 3 probably-open pages is the overstatement this split
    // exists to remove.
    assert.match(
      result.strandedBacklog.note,
      /1 tab\(s\) on regular were asked to close and did not/u,
    );
    assert.doesNotMatch(result.strandedBacklog.note, /3 tab\(s\) were asked/u);
    assert.match(result.strandedBacklog.note, /probably still open/u);
    // The remainder is reported, in its own sentence, rather than dropped:
    // a note whose parts do not add up to its own total sends a reader
    // looking for a bug in the instrument.
    assert.match(result.strandedBacklog.note, /further 2 tab\(s\) hold records/u);
    assert.match(result.strandedBacklog.note, /never answered/u);
  });
});

test('a row asked about but carrying no refusal is counted, not escalated', async () => {
  // The third population, and the reason both counts are read from their own
  // columns: a refused row stays eligible to be asked again, so
  // `close_attempts >= 1` with `close_failed = 0` is reachable, and it
  // belongs to neither count. Deriving either by subtraction would file this
  // row under "a page is probably still open", reintroducing the
  // overstatement by arithmetic.
  await withBroker(async ({ broker, store, environment }) => {
    const stale = environment.leaseSeconds + 60;
    seedStrandedTab(store.db, 'regular', stale, { closeFailed: false, closeAttempts: 1 });

    const result = await broker.claim(claimInput({ browser: 'regular' }));
    assert.equal(result.outcome, 'granted');
    assert.ok(result.strandedBacklog !== undefined, 'the backlog was not reported');
    assert.equal(result.strandedBacklog.stranded, 1, 'the row is counted in the total');
    assert.match(result.strandedBacklog.note, /1 tab\(s\) on regular hold records/u);
    assert.doesNotMatch(result.strandedBacklog.note, /probably still open/u);
  });
});
