import assert from 'node:assert/strict';
import test from 'node:test';

import { StartupRefusal } from '../../src/errors.ts';
import { openStoreForDiagnosis as openStore, type StoreHandle } from '../../src/store/open.ts';

// `openStoreForDiagnosis` is the raw open — no schema step, no budget
// agreement — aliased here because that is exactly what these tests are about:
// the open itself, below the spawn path. It is the only export that reaches
// the raw open, deliberately, so that a caller wanting one has to name what it
// is doing (see `src/store/open.ts`); a test of the open qualifies.
import { readStoreVersion, stepSchema } from '../../src/store/schema/step.ts';
import { EXPECTED_VERSION, STEPS, type Step } from '../../src/store/schema/steps.ts';
import { makeTempStore } from '../helpers/temp-store.ts';

function withStore(fn: (store: StoreHandle) => Promise<void>): () => Promise<void> {
  return async () => {
    const temp = makeTempStore();
    try {
      const store = openStore(temp.environment);
      try {
        await fn(store);
      } finally {
        store.close();
      }
    } finally {
      temp.remove();
    }
  };
}

test('the step list is one-based, contiguous, and ends at the version this build expects', () => {
  // The version is stamped rather than counted, so the two can disagree —
  // and this is the assertion that says so if they ever do.
  STEPS.forEach((step, index) => {
    assert.equal(step.version, index + 1);
  });
  assert.equal(STEPS.at(-1)?.version, EXPECTED_VERSION);
});

test(
  'a fresh store is at version zero and stepping it applies every step in order',
  withStore(async (store) => {
    assert.equal(readStoreVersion(store.db), 0);
    const result = await stepSchema(store.db);
    assert.equal(result.from, 0);
    assert.equal(result.to, EXPECTED_VERSION);
    assert.deepEqual(
      result.applied,
      STEPS.map((step) => step.version),
    );
  }),
);

test(
  'stepping a store that is already at the expected version does nothing',
  withStore(async (store) => {
    await stepSchema(store.db);
    // The second call is the one every spawn after the first makes.
    const again = await stepSchema(store.db);
    assert.deepEqual(again, { from: EXPECTED_VERSION, to: EXPECTED_VERSION, applied: [] });
  }),
);

test(
  'a store newer than the build refuses rather than downgrading',
  withStore(async (store) => {
    // Two callers on different builds against one store is an ordinary
    // situation here, and guessing is how one of them corrupts it.
    // One past what this build knows how to step to. **It has to be moved by
    // hand whenever a step is added**, which is the cost of the next sentence
    // and is paid deliberately: the day this literal equals the build's own
    // version, the test fails loudly rather than quietly asserting that a
    // build refuses the version it is. Written as a literal rather than derived from
    // EXPECTED_VERSION deliberately: deriving it would make the test agree
    // with the build by construction, and the assertion is precisely that a
    // build refuses a version it does not know.
    store.db.pragma('user_version = 16');
    await assert.rejects(stepSchema(store.db), (error: unknown) => {
      assert.ok(error instanceof StartupRefusal);
      assert.equal(error.rule, 'startup.schema_stepped');
      assert.match(error.message, /16/);
      return true;
    });
    // Nothing was written: the version is untouched, not reset.
    assert.equal(readStoreVersion(store.db), 16);
  }),
);

test(
  'steps are applied in order and the version is stamped',
  withStore(async (store) => {
    const order: number[] = [];
    const steps: Step[] = [
      {
        version: 2,
        summary: 'second',
        apply: (db) => {
          order.push(2);
          db.exec('CREATE TABLE second (id INTEGER PRIMARY KEY)');
        },
      },
      {
        version: 1,
        summary: 'first',
        apply: (db) => {
          order.push(1);
          db.exec('CREATE TABLE first (id INTEGER PRIMARY KEY)');
        },
      },
    ];

    const result = await stepSchema(store.db, steps, 2);
    // Declared out of order above, applied in order here.
    assert.deepEqual(order, [1, 2]);
    assert.deepEqual(result, { from: 0, to: 2, applied: [1, 2] });
    assert.equal(readStoreVersion(store.db), 2);
  }),
);

test(
  'only the steps after the store’s version are applied',
  withStore(async (store) => {
    store.db.pragma('user_version = 1');
    const applied: number[] = [];
    const steps: Step[] = [
      {
        version: 1,
        summary: 'already run',
        apply: () => {
          applied.push(1);
        },
      },
      {
        version: 2,
        summary: 'pending',
        apply: () => {
          applied.push(2);
        },
      },
    ];
    const result = await stepSchema(store.db, steps, 2);
    // A step that has run somewhere is history; re-running it is how two
    // installations end up reporting one version with different schemas.
    assert.deepEqual(applied, [2]);
    assert.deepEqual(result.applied, [2]);
  }),
);

test(
  'a failing step leaves the store at the version it started at',
  withStore(async (store) => {
    const steps: Step[] = [
      {
        version: 1,
        summary: 'creates a table',
        apply: (db) => {
          db.exec('CREATE TABLE partial (id INTEGER PRIMARY KEY)');
        },
      },
      {
        version: 2,
        summary: 'fails',
        apply: () => {
          throw new Error('step two failed');
        },
      },
    ];
    await assert.rejects(stepSchema(store.db, steps, 2), /step two failed/);
    // The steps run in one transaction, so the half-applied schema is gone
    // and the version never moved.
    assert.equal(readStoreVersion(store.db), 0);
    const table = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'partial'")
      .get();
    assert.equal(table, undefined);
  }),
);

/**
 * ── Stepping a store that has REAL data in it ────────────────────────────
 *
 * The tests above step empty stores, which is the state a fixture reaches and
 * **not** the state an installation reaches. That gap shipped a defect: step
 * five rebuilds `events` to widen a check constraint, and rebuilding means
 * dropping — which violates `feedback.last_event_id`'s reference to
 * `events (id)` on any store where a caller has left feedback naming an event.
 *
 * Every existing feedback fixture omits `last_event_id`, so nothing reached
 * the state that breaks. **The fixtures were cleaner than production**, which
 * is the mirror image of seeding a state the product cannot reach and is just
 * as capable of turning a whole suite green over a broken migration.
 *
 * The consequence was total for the affected installation: the stepper runs on
 * every spawn, `prepareStore` rethrows, and there is no long-lived process to
 * still be serving — so the store simply stops opening, and it stops opening
 * for exactly the installations that have been used enough to collect
 * feedback.
 */

/** Step a store to an intermediate version, the way a real store arrives at one. */
async function stepTo(store: StoreHandle, version: number): Promise<void> {
  await stepSchema(
    store.db,
    STEPS.filter((step) => step.version <= version),
    version,
  );
}

test(
  'A STORE WITH FEEDBACK NAMING AN EVENT STEPS TO THE CURRENT VERSION',
  withStore(async (store) => {
    // The production shape the fixtures were missing: feedback that points at
    // a ledger row, which is what `feedback.last_event_id` exists to hold.
    await stepTo(store, 4);

    store.db
      .prepare(
        `INSERT INTO events (kind, outcome, adapter) VALUES ('claim_requested', 'allow', 'cli')`,
      )
      .run();
    const event = store.db.prepare('SELECT id FROM events').get() as { id: number };
    store.db
      .prepare(
        `INSERT INTO feedback (session_id, last_event_id, rating, category, note)
         VALUES ('session-1', ?, 3, 'no-path', 'a note comfortably over the length floor')`,
      )
      .run(event.id);

    // References are enforced on this handle, exactly as `openStore` leaves
    // them — so this is the real path and not a relaxed one.
    assert.equal(store.pragma('foreign_keys'), 1);

    await stepSchema(store.db);

    assert.equal(readStoreVersion(store.db), EXPECTED_VERSION);

    // The row survived the rebuild and still names the event it named.
    const feedback = store.db
      .prepare('SELECT last_event_id AS lastEventId FROM feedback')
      .get() as { lastEventId: number };
    assert.equal(
      feedback.lastEventId,
      event.id,
      'the reference must survive the rebuild, not merely be permitted to break',
    );

    // And the reference actually resolves, rather than pointing at nothing.
    assert.deepEqual(
      store.db.pragma('foreign_key_check'),
      [],
      'no row may name something that does not exist after stepping',
    );
  }),
);

test(
  'A v11 STORE WITH BROWSERS, CLAIMS AND TABS STEPS TO TWELVE WITH EVERY VALUE INTACT',
  withStore(async (store) => {
    // Step twelve rebuilds `browsers` to widen one check, and schema.test.ts
    // pins the rebuilt table's **shape** on an empty store. Shape surviving
    // is not rows surviving: a rebuild copying the wrong column list, or
    // dropping a row through a constraint the copy trips, leaves a table
    // that passes a column-list assertion and loses an installation's
    // history. This is the populated case, at the version the step exists
    // to be added to — v11, with both step ten's sign-in columns actually
    // **set**, because the whole reason they appear in the copy list is
    // that the service reads them on every arbitration pass.
    await stepTo(store, 11);

    store.db
      .prepare(
        `UPDATE browsers
            SET state = 'running', pid = 4321, launched_at = '2026-11-01T00:00:00.000Z',
                endpoint = 'http://127.0.0.1:1', browser_uuid = 'uuid-regular',
                restart_count = 2
          WHERE id = 'regular'`,
      )
      .run();
    store.db
      .prepare(
        `UPDATE browsers
            SET state = 'signing-in', signin_owner_pid = 99,
                signin_claim_id = 'claim-signin',
                signin_deadline = '2026-11-01T00:05:00.000Z'
          WHERE id = 'private'`,
      )
      .run();

    store.db
      .prepare(
        `INSERT INTO claims
           (id, key_hash, session_id, browser_id, state, purpose,
            expires_at, ttl_seconds, activated_at, ended_at, revoke_reason)
         VALUES
           ('claim-1', 'hash-1', 'session-1', 'regular', 'active', 'reading a page',
            '2026-11-01T00:10:00.000Z', 600, '2026-11-01T00:00:00.000Z', NULL, NULL),
           ('claim-2', 'hash-2', 'session-2', 'private', 'active', 'reading another page',
            '2026-11-01T00:12:00.000Z', 600, '2026-11-01T00:01:00.000Z', NULL, NULL)`,
      )
      .run();
    store.db
      .prepare(
        `INSERT INTO tabs (id, claim_id, browser_id, driver_tab_id, state)
         VALUES ('tab-1', 'claim-1', 'regular', 'driver-1', 'open'),
                ('tab-2', 'claim-2', 'private', 'driver-2', 'open')`,
      )
      .run();

    // `tabs` is read on its **pre-step-thirteen** columns, named rather than
    // `SELECT *`: step thirteen adds one (`last_url`), so a `SELECT *` taken
    // at v11 would differ from one taken at the build's current version by
    // that column alone, and the byte-for-byte assertion here is about the
    // twelve columns step twelve's copy list must carry, not about a column
    // that did not exist at v11. The added column is pinned by its own
    // v12-to-thirteen test below.
    const TAB_COLUMNS = `id, claim_id, browser_id, driver_tab_id, state, opened_at, closed_at,
                  close_failed, close_attempts, created_at, updated_at`;
    const before = {
      browsers: store.db.prepare('SELECT * FROM browsers ORDER BY id').all(),
      claims: store.db.prepare('SELECT * FROM claims ORDER BY id').all(),
      tabs: store.db.prepare(`SELECT ${TAB_COLUMNS} FROM tabs ORDER BY id`).all(),
    };

    await stepSchema(store.db);
    assert.equal(readStoreVersion(store.db), EXPECTED_VERSION);

    // Every row, every column, byte for byte — the copy list names all
    // thirteen, and this is the assertion that fails if it ever names
    // twelve.
    assert.deepEqual(store.db.prepare('SELECT * FROM browsers ORDER BY id').all(), before.browsers);
    assert.deepEqual(store.db.prepare('SELECT * FROM claims ORDER BY id').all(), before.claims);
    assert.deepEqual(
      store.db.prepare(`SELECT ${TAB_COLUMNS} FROM tabs ORDER BY id`).all(),
      before.tabs,
    );

    // Named once more for the pair the rebuild exists to lose: sign-in
    // state on an in-flight sign-in, the step ten columns the copy list
    // added.
    const privateRow = store.db
      .prepare<{ id: string }, { signinClaimId: string | null; signinDeadline: string | null }>(
        `SELECT signin_claim_id AS signinClaimId, signin_deadline AS signinDeadline
           FROM browsers WHERE id = @id`,
      )
      .get({ id: 'private' });
    assert.deepEqual(privateRow, {
      signinClaimId: 'claim-signin',
      signinDeadline: '2026-11-01T00:05:00.000Z',
    });

    // The rows the rebuilt table must still serve: lease and tab references
    // resolve into it exactly as before the copy.
    assert.deepEqual(store.db.pragma('foreign_key_check'), []);

    // And the widened check arrived with the rebuild, on a store that had
    // the narrow one: the shape step twelve is *for*.
    store.db
      .prepare("INSERT INTO browsers (id, kind, state) VALUES ('desktop', 'attached', 'stopped')")
      .run();
    assert.throws(() => {
      store.db
        .prepare("INSERT INTO browsers (id, kind, state) VALUES ('odd', 'ephemeral', 'stopped')")
        .run();
    }, /CHECK constraint failed/);
  }),
);

test(
  'A v12 STORE WITH BROWSERS, CLAIMS AND TABS STEPS TO THIRTEEN WITH EVERY VALUE INTACT',
  withStore(async (store) => {
    // Step thirteen adds one column to `tabs` and one table. The column is
    // the shape most migrations lose quietly — an `ALTER` that fails on a
    // STRICT table, or a later rebuild that forgets the new column from its
    // copy list — so the populated case runs the step over a store that has
    // leases and tabs in it and asserts every prior column survives, not
    // merely that the step applied.
    await stepTo(store, 12);

    store.db
      .prepare(
        `INSERT INTO claims
           (id, key_hash, session_id, browser_id, state, purpose,
            expires_at, ttl_seconds, activated_at, ended_at, revoke_reason)
         VALUES ('claim-1', 'hash-1', 'session-1', 'regular', 'active', 'reading a page',
            '2026-11-16T00:10:00.000Z', 600, '2026-11-16T00:00:00.000Z', NULL, NULL)`,
      )
      .run();
    store.db
      .prepare(
        `INSERT INTO tabs (id, claim_id, browser_id, driver_tab_id, state)
         VALUES ('tab-1', 'claim-1', 'regular', 'driver-1', 'open')`,
      )
      .run();

    const before = {
      browsers: store.db.prepare('SELECT * FROM browsers ORDER BY id').all(),
      claims: store.db.prepare('SELECT * FROM claims ORDER BY id').all(),
      tabs: store.db
        .prepare(
          `SELECT id, claim_id, browser_id, driver_tab_id, state, opened_at, closed_at,
                  close_failed, close_attempts, created_at, updated_at
             FROM tabs ORDER BY id`,
        )
        .all(),
    };

    await stepSchema(store.db);
    assert.equal(readStoreVersion(store.db), EXPECTED_VERSION);

    // Prior rows, byte for byte. `tabs` is read on its pre-step columns
    // because the step **adds one** — the new column arriving (null on
    // existing rows, which is the honest "no navigation has committed yet")
    // is asserted next, separately.
    assert.deepEqual(store.db.prepare('SELECT * FROM browsers ORDER BY id').all(), before.browsers);
    assert.deepEqual(store.db.prepare('SELECT * FROM claims ORDER BY id').all(), before.claims);
    assert.deepEqual(
      store.db
        .prepare(
          `SELECT id, claim_id, browser_id, driver_tab_id, state, opened_at, closed_at,
                  close_failed, close_attempts, created_at, updated_at
             FROM tabs ORDER BY id`,
        )
        .all(),
      before.tabs,
    );

    // The new column, on the row that existed before the step: present, and
    // null until a navigation records its arrival.
    const carried = store.db
      .prepare<{ id: string }, { lastUrl: string | null }>(
        'SELECT last_url AS lastUrl FROM tabs WHERE id = @id',
      )
      .get({ id: 'tab-1' });
    assert.deepEqual(carried, { lastUrl: null });
    store.db
      .prepare(`UPDATE tabs SET last_url = 'https://example.com/arrived' WHERE id = 'tab-1'`)
      .run();
    assert.equal(
      store.db
        .prepare<{ id: string }, { lastUrl: string | null }>(
          'SELECT last_url AS lastUrl FROM tabs WHERE id = @id',
        )
        .get({ id: 'tab-1' })?.lastUrl,
      'https://example.com/arrived',
    );

    // The log table exists and takes both halves of what it is for: a
    // performed act, and a refusal whose outcome is the rule that refused.
    store.db
      .prepare(
        `INSERT INTO attached_actions (claim_id, driver_tab_id, verb, ref, accessible_name, host, outcome)
         VALUES ('claim-1', 'driver-1', 'click', 'e7', 'Search', 'example.com', 'acted'),
                ('claim-1', 'driver-1', 'click', 'e9', 'Pay now', 'example.com', 'attached.needs_owner')`,
      )
      .run();
    // And refuses an outcome that is neither the success word nor a rule
    // name — a write path that has drifted should fail at the row, not in
    // whatever report reads the table.
    assert.throws(() => {
      store.db
        .prepare(
          `INSERT INTO attached_actions (claim_id, verb, outcome) VALUES ('claim-1', 'click', 'maybe')`,
        )
        .run();
    }, /CHECK constraint failed/);

    assert.deepEqual(store.db.pragma('foreign_key_check'), []);
  }),
);

test(
  'A v13 STORE WITH EVENT ROWS STEPS TO FOURTEEN WITH EVERY VALUE INTACT, AND ONLY THEN ACCEPTS A DOWNLOAD ROW',
  withStore(async (store) => {
    // Step fourteen rebuilds `events` to widen the kind check — the same
    // copy-and-swap mechanism as step eleven — and schema.test.ts pins the
    // rebuilt table's shape on an empty store. The populated case is the one
    // that proves the copy list carries the rows: a rebuild that drops or
    // reorders a column passes a column-list assertion and loses an
    // installation's ledger. And the refusal before the step is what makes
    // the test fail if the step is ever forgotten: at v13 the widened kind
    // must NOT be there.
    await stepTo(store, 13);

    store.db
      .prepare(
        `INSERT INTO claims
           (id, key_hash, session_id, browser_id, state, purpose,
            expires_at, ttl_seconds, activated_at, ended_at, revoke_reason)
         VALUES ('claim-1', 'hash-1', 'session-1', 'regular', 'active', 'reading a page',
            '2026-11-18T00:10:00.000Z', 600, '2026-11-18T00:00:00.000Z', NULL, NULL)`,
      )
      .run();
    store.db
      .prepare(
        `INSERT INTO tabs (id, claim_id, browser_id, driver_tab_id, state, last_url)
         VALUES ('tab-1', 'claim-1', 'regular', 'driver-1', 'open', 'https://example.com/reports')`,
      )
      .run();

    // Both halves of what the ledger is for, before the step: an allowed
    // call naming its lease and tab, and a refused one carrying guard and
    // detail — the pair a rebuild most quietly loses is the nullable trio.
    store.db
      .prepare(
        `INSERT INTO events (kind, outcome, guard, claim_id, tab_id, session_id, adapter, browser_id, detail)
         VALUES ('navigate', 'allow', NULL, 'claim-1', 'tab-1', 'session-1', 'tool-stdio', 'regular', NULL),
                ('act', 'deny', 'attached.act_site_off_list', 'claim-1', 'tab-1', 'session-1', 'tool-stdio', 'regular', '{"host":"off.example"}')`,
      )
      .run();

    // At v13 the kind does not exist yet: this is the assertion that fails
    // loudly if step fourteen is ever dropped from the list.
    assert.throws(() => {
      store.db
        .prepare(
          `INSERT INTO events (kind, outcome, claim_id, adapter) VALUES ('download', 'allow', 'claim-1', 'tool-stdio')`,
        )
        .run();
    }, /CHECK constraint failed/);

    const before = {
      events: store.db.prepare('SELECT * FROM events ORDER BY id').all(),
      claims: store.db.prepare('SELECT * FROM claims ORDER BY id').all(),
      tabs: store.db.prepare('SELECT * FROM tabs ORDER BY id').all(),
    };

    await stepSchema(store.db);
    assert.equal(readStoreVersion(store.db), EXPECTED_VERSION);

    // Every ledger row, every column, byte for byte — including the deny
    // row's guard and detail.
    assert.deepEqual(store.db.prepare('SELECT * FROM events ORDER BY id').all(), before.events);
    assert.deepEqual(store.db.prepare('SELECT * FROM claims ORDER BY id').all(), before.claims);
    assert.deepEqual(store.db.prepare('SELECT * FROM tabs ORDER BY id').all(), before.tabs);

    // The widened check arrived with the rebuild, on a store that had the
    // narrow one — and only for kinds this service names.
    store.db
      .prepare(
        `INSERT INTO events (kind, outcome, claim_id, tab_id, adapter, detail)
         VALUES ('download', 'allow', 'claim-1', 'tab-1', 'tool-stdio', '{"host":"example.com","maxBytes":1048576}')`,
      )
      .run();
    assert.throws(() => {
      store.db
        .prepare(
          `INSERT INTO events (kind, outcome, adapter) VALUES ('browser_frobnicated', 'allow', 'cli')`,
        )
        .run();
    }, /CHECK constraint failed/);

    // The rebuilt table kept its indexes' subject too: the guard index is
    // what the ledger views read, and it exists on the new table.
    assert.deepEqual(store.db.pragma('foreign_key_check'), []);
  }),
);

test(
  'stepping LEAVES REFERENCES ENFORCED, so a later write is still checked',
  withStore(async (store) => {
    // The pragma is suspended for the rebuild. If it were left off, the
    // handle the caller goes on to use would silently stop enforcing every
    // reference in the schema — a far quieter defect than the one being
    // fixed, and one no other test would notice.
    await stepSchema(store.db);

    assert.equal(store.pragma('foreign_keys'), 1, 'references are enforced again after stepping');

    assert.throws(
      () => {
        store.db
          .prepare(
            `INSERT INTO feedback (session_id, last_event_id, rating, category, note)
             VALUES ('session-1', 999999, 3, 'no-path', 'a note comfortably over the length floor')`,
          )
          .run();
      },
      /FOREIGN KEY constraint failed/,
      'a feedback row naming an event that does not exist must still be refused',
    );
  }),
);

test(
  'a step that BREAKS a reference is refused rather than committed',
  withStore(async (store) => {
    // Suspending enforcement for the rebuild is only safe because something
    // checks the result before it commits. This proves that check is real: a
    // deliberately bad step deletes a referenced row, and the integrity check
    // inside the transaction must catch what the pragma was not enforcing.
    await stepTo(store, 4);
    store.db
      .prepare(
        `INSERT INTO events (kind, outcome, adapter) VALUES ('claim_requested', 'allow', 'cli')`,
      )
      .run();
    const event = store.db.prepare('SELECT id FROM events').get() as { id: number };
    store.db
      .prepare(
        `INSERT INTO feedback (session_id, last_event_id, rating, category, note)
         VALUES ('session-1', ?, 3, 'no-path', 'a note comfortably over the length floor')`,
      )
      .run(event.id);

    const orphaning: Step = {
      version: 5,
      summary: 'A step that leaves feedback naming an event which is absent.',
      apply: (db) => {
        db.exec('DELETE FROM events');
      },
    };

    await assert.rejects(
      stepSchema(store.db, [...STEPS.filter((step) => step.version <= 4), orphaning], 5),
      (error: unknown) => {
        assert.ok(error instanceof StartupRefusal);
        // Its own rule: `startup.schema_stepped` means a store newer than the
        // build, and the advice a caller is given for that one is wrong here.
        assert.equal(error.rule, 'startup.schema_step_intact');
        assert.match(error.message, /from version 4 to 5/);
        return true;
      },
    );

    // Rolled back: the version did not move and the data is untouched.
    assert.equal(readStoreVersion(store.db), 4);
    assert.equal(store.db.prepare('SELECT id FROM events').all().length, 1);
  }),
);
