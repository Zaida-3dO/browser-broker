import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { checkSignInSession } from '../../src/doctor/checks.ts';
import {
  CHROMIUM_EPOCH_OFFSET_MICROSECONDS,
  COOKIE_STORE_CANDIDATES,
  COOKIE_STORE_RELATIVE,
  inspectProfileSession,
  inspectProfileSessionsForOrigin,
  parseOriginHost,
  realCookieStoreReader,
  type CookieStoreReader,
  type StoredCookieRow,
} from '../../src/doctor/session.ts';

/**
 * Whether the doctor can honestly tell a signed-in profile from a fresh one.
 *
 * ── Why the interesting assertions are about what it REFUSES to claim ───
 *
 * The house standard names *a check that claims what it cannot see* as a
 * hollow shape, and this check is the one most exposed to it: the obvious
 * implementation — does the cookie file exist — **cannot fail**, because a
 * browser creates that file on its first run whether or not anything is ever
 * stored in it. Measured, on a real browser, in the headed test at the bottom
 * of this file.
 *
 * So most of what is asserted here is the honesty of the negative cases: a
 * zero count while a browser is live is `unknown` and says why, and a zero
 * count with no browser is `unknown` **with the reason stated as absence of
 * evidence** rather than as a verdict.
 */

/** A profile root with a profile directory in it, and nothing else. */
function temporaryProfile(browser: string): {
  root: string;
  directory: string;
  remove: () => void;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-session-'));
  const directory = path.join(root, browser);
  fs.mkdirSync(directory, { recursive: true });
  return {
    root,
    directory,
    remove: () => {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A reader that answers whatever the test needs, so failure paths are reachable. */
function readerReturning(result: { count: number } | { error: string }): CookieStoreReader {
  return {
    countCookies: () => result,
    // The whole-profile inspection never reads rows; this exists so the
    // seam has one contract. A test that reaches it says what it answers.
    readCookieRows: () => ({ rows: [] }),
  };
}

/** Put a cookie store file where the real one lives. Contents are the reader's business. */
function writeCookieStore(directory: string): string {
  const file = path.join(directory, ...COOKIE_STORE_RELATIVE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
}

/** The modern (M96+) and legacy layouts, named so the tests read as the layouts they are. */
const MODERN_LAYOUT = COOKIE_STORE_CANDIDATES[0] ?? [];
const LEGACY_LAYOUT = COOKIE_STORE_CANDIDATES[1] ?? [];

/** Put a cookie store file at one specific candidate layout. */
function writeStoreAt(directory: string, relative: readonly string[]): string {
  const file = path.join(directory, ...relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
}

/** A reader that answers per file, so the ordering tests can tell the two stores apart. */
function readerByFile(counts: ReadonlyMap<string, number>): CookieStoreReader {
  return {
    countCookies: (file) => {
      const count = counts.get(file);
      assert.notEqual(count, undefined, `the reader was pointed at an unexpected file: ${file}`);
      return { count: count ?? 0 };
    },
    readCookieRows: () => ({ rows: [] }),
  };
}

test('no profile at all is reported as such, not as "not signed in"', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-session-'));
  try {
    const probe = inspectProfileSession(root, 'regular');
    assert.equal(probe.evidence, 'no-profile');

    const check = checkSignInSession('regular', probe);
    // A fresh install is not a broken install: `unknown`, never `failed`.
    assert.equal(check.status, 'unknown');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stored cookies are reported as a session, and the count is given', () => {
  const profile = temporaryProfile('regular');
  try {
    writeCookieStore(profile.directory);
    const probe = inspectProfileSession(profile.root, 'regular', {
      reader: readerReturning({ count: 7 }),
    });

    assert.equal(probe.evidence, 'session-present');
    assert.equal(probe.cookieCount, 7);

    const check = checkSignInSession('regular', probe);
    assert.equal(check.status, 'ok');
    assert.match(check.detail, /7/u, 'the count a person would act on was not reported');
  } finally {
    profile.remove();
  }
});

test('A ZERO COUNT WITH A BROWSER RUNNING IS UNKNOWN, NOT "NOT SIGNED IN"', () => {
  const profile = temporaryProfile('regular');
  try {
    writeCookieStore(profile.directory);
    const probe = inspectProfileSession(profile.root, 'regular', {
      reader: readerReturning({ count: 0 }),
      browserRunning: true,
    });

    // **This is the measured case.** A browser writes its cookies down when
    // it shuts down cleanly, so a zero read while one is live is a count of
    // what has been flushed rather than of what the session holds. Reporting
    // it as "not signed in" would tell somebody their sign-in had failed at
    // the exact moment it had just succeeded.
    assert.equal(probe.evidence, 'undetermined');
    assert.match(
      probe.reason ?? '',
      /flush|clean|shut/iu,
      'the reason did not explain why the answer is unknown',
    );

    const check = checkSignInSession('regular', probe);
    assert.equal(check.status, 'unknown');
    assert.notEqual(check.status, 'failed', 'a live browser was reported as a fault');
  } finally {
    profile.remove();
  }
});

test('a zero count with no browser is absence of evidence, and says so', () => {
  const profile = temporaryProfile('regular');
  try {
    writeCookieStore(profile.directory);
    const probe = inspectProfileSession(profile.root, 'regular', {
      reader: readerReturning({ count: 0 }),
      browserRunning: false,
    });

    assert.equal(probe.evidence, 'no-session-found');

    const check = checkSignInSession('regular', probe);
    // Still `unknown` rather than `failed`: an unsigned profile is the
    // ordinary state of every installation until somebody signs in, and a
    // readiness check that went red on it would be one people learn to
    // ignore.
    assert.equal(check.status, 'unknown');
    // And it names the limit of what it can see — a site keeping its session
    // in local storage looks exactly like this.
    assert.match(check.detail, /local storage|evidence/iu);
    // A negative answer owes the person the next step.
    assert.match(check.remedy ?? '', /login/u);
  } finally {
    profile.remove();
  }
});

test('an unreadable cookie store concludes nothing, and reports why', () => {
  const profile = temporaryProfile('regular');
  try {
    writeCookieStore(profile.directory);
    const probe = inspectProfileSession(profile.root, 'regular', {
      reader: readerReturning({ error: 'database is locked' }),
    });

    assert.equal(probe.evidence, 'undetermined');
    assert.match(probe.reason ?? '', /locked/u, 'the underlying cause was swallowed');

    const check = checkSignInSession('regular', probe);
    assert.equal(check.status, 'unknown');
  } finally {
    profile.remove();
  }
});

test('A PROFILE WITH NO COOKIE STORE CONCLUDES NOTHING, AND CLAIMS NOTHING ABOUT THE WORLD', () => {
  const profile = temporaryProfile('regular');
  try {
    // Deliberately no store file written, at either candidate layout.
    const probe = inspectProfileSession(profile.root, 'regular', {
      reader: readerReturning({ count: 99 }),
    });

    // **The defect this branch shipped.** It used to answer `no-session-found`
    // with a reason saying the browser had never written a store and no
    // browser had run against the profile — a claim about the world drawn
    // from one path being absent. It was wrong on a real machine whose
    // profile kept the pre-M96 layout, and it would be wrong again for any
    // layout neither candidate names.
    assert.equal(probe.evidence, 'undetermined');

    // A count from a file that was never opened is not a measurement. The
    // field must be absent, not zero — `0` reads as *we counted and found
    // none*, which is the same overstatement in numeric form.
    assert.equal(probe.cookieCount, undefined, 'a count was reported from a file never opened');
    assert.ok(
      !Object.prototype.hasOwnProperty.call(probe, 'cookieCount'),
      'cookieCount is present as a key, so a JSON consumer still sees a fabricated count',
    );

    // **The tone is the deliverable**, so it is asserted on directly. Each of
    // these phrases is a statement about what has happened on the machine,
    // and none of them is supported by a file not being at a path.
    for (const forbidden of [/has never run/iu, /no browser has/iu, /never written/iu]) {
      assert.doesNotMatch(
        probe.reason ?? '',
        forbidden,
        `the reason still claims more than it can see: ${String(forbidden)}`,
      );
    }

    // And it says what it did look for, which is what lets somebody check the
    // answer against their own machine.
    assert.match(probe.reason ?? '', /Default\/Network\/Cookies/u);
    assert.match(probe.reason ?? '', /Default\/Cookies/u);

    const check = checkSignInSession('regular', probe);
    assert.equal(check.status, 'unknown');
    // An `undetermined` carrying a remedy would un-say its own uncertainty.
    assert.equal(check.remedy, undefined, 'a remedy was attached to a non-answer');
  } finally {
    profile.remove();
  }
});

test('THE PRE-M96 LAYOUT IS FOUND, AND IS A SESSION LIKE ANY OTHER', () => {
  const profile = temporaryProfile('regular');
  try {
    // Only `Default/Cookies`, the layout Chromium uses before M96. A check
    // that looks only under `Default/Network/` finds nothing here and calls a
    // signed-in profile unused.
    writeStoreAt(profile.directory, LEGACY_LAYOUT);

    const probe = inspectProfileSession(profile.root, 'regular', {
      reader: readerReturning({ count: 4 }),
      browserRunning: false,
    });

    assert.equal(probe.evidence, 'session-present');
    assert.equal(probe.cookieCount, 4);
    assert.equal(probe.storeRelativePath, 'Default/Cookies');

    const check = checkSignInSession('regular', probe);
    assert.equal(check.status, 'ok');
  } finally {
    profile.remove();
  }
});

test('the modern layout is found, and is named relative to the profile', () => {
  const profile = temporaryProfile('regular');
  try {
    writeStoreAt(profile.directory, MODERN_LAYOUT);

    const probe = inspectProfileSession(profile.root, 'regular', {
      reader: readerReturning({ count: 12 }),
      browserRunning: false,
    });

    assert.equal(probe.evidence, 'session-present');
    assert.equal(probe.storeRelativePath, 'Default/Network/Cookies');
    // §1.7a: never an absolute path. The profile root is a temporary
    // directory, so its appearance would be unmistakable.
    assert.ok(
      !(probe.storeRelativePath ?? '').includes(profile.root),
      'an absolute path was emitted',
    );
  } finally {
    profile.remove();
  }
});

test('WITH BOTH LAYOUTS PRESENT THE MODERN ONE WINS, AND THE OTHER IS NAMED NOT SUMMED', () => {
  const profile = temporaryProfile('regular');
  try {
    // A profile migrated across M96 holds both files. Summing them would
    // count one store twice.
    const modern = writeStoreAt(profile.directory, MODERN_LAYOUT);
    const legacy = writeStoreAt(profile.directory, LEGACY_LAYOUT);

    const probe = inspectProfileSession(profile.root, 'regular', {
      reader: readerByFile(
        new Map([
          [modern, 3],
          [legacy, 9],
        ]),
      ),
      browserRunning: false,
    });

    assert.equal(probe.evidence, 'session-present');
    assert.equal(probe.storeRelativePath, 'Default/Network/Cookies');
    // 3, not 9 and not 12: the modern store's count alone.
    assert.equal(probe.cookieCount, 3);
    // The other one is mentioned rather than silently ignored, because a
    // person debugging a count they do not recognise needs to know a second
    // store exists.
    assert.match(probe.reason ?? '', /Default\/Cookies/u);
  } finally {
    profile.remove();
  }
});

test('ORDERING IS PINNED: a modern store holding zero beats a legacy one holding rows', () => {
  const profile = temporaryProfile('regular');
  try {
    const modern = writeStoreAt(profile.directory, MODERN_LAYOUT);
    const legacy = writeStoreAt(profile.directory, LEGACY_LAYOUT);

    const probe = inspectProfileSession(profile.root, 'regular', {
      reader: readerByFile(
        new Map([
          [modern, 0],
          [legacy, 5],
        ]),
      ),
      browserRunning: false,
    });

    // **This is the assertion that pins the order rather than merely
    // exercising it.** Read `Default/Cookies` first, or sum the two, and this
    // reports `session-present` from five rows the browser in use has already
    // migrated away from. The store the browser writes to says zero, so the
    // answer is the negative.
    assert.equal(probe.evidence, 'no-session-found');
    assert.equal(probe.storeRelativePath, 'Default/Network/Cookies');
  } finally {
    profile.remove();
  }
});

test('A ZERO COUNT WITH NOBODY HAVING ASKED ABOUT THE BROWSER IS UNKNOWN, NOT THE NEGATIVE', () => {
  const profile = temporaryProfile('regular');
  try {
    writeCookieStore(profile.directory);

    // `browserRunning` deliberately not supplied — the state every shipped
    // build was permanently in, because no production caller passed a
    // discovery probe.
    const unasked = inspectProfileSession(profile.root, 'regular', {
      reader: readerReturning({ count: 0 }),
    });

    assert.equal(unasked.evidence, 'undetermined');

    // And its reason must not be the live-browser reason: they are different
    // situations and the one a person is in decides what they do next.
    const live = inspectProfileSession(profile.root, 'regular', {
      reader: readerReturning({ count: 0 }),
      browserRunning: true,
    });
    assert.equal(live.evidence, 'undetermined');
    assert.notEqual(
      unasked.reason,
      live.reason,
      'the unasked case was given the running-browser explanation, which asserts a browser is live',
    );
    // The unasked reason says the question was not settled; the live one
    // tells somebody to close their browser, which would be wrong advice here.
    assert.doesNotMatch(unasked.reason ?? '', /Close the browser/u);

    const check = checkSignInSession('regular', unasked);
    assert.equal(check.status, 'unknown');
    assert.equal(check.remedy, undefined, '`broker login` was offered on a non-answer');
  } finally {
    profile.remove();
  }
});

test('`broker login` is offered ONLY on a genuine no-session-found', () => {
  const profile = temporaryProfile('regular');
  try {
    writeCookieStore(profile.directory);

    // The one state that earns it: store found, opened, genuinely zero rows,
    // and a browser measured not to be running.
    const genuine = inspectProfileSession(profile.root, 'regular', {
      reader: readerReturning({ count: 0 }),
      browserRunning: false,
    });
    assert.equal(genuine.evidence, 'no-session-found');
    assert.match(checkSignInSession('regular', genuine).remedy ?? '', /broker login/u);

    // Every other probe shape must not carry it. A remedy asserts the
    // reader's system is in a particular state, so one attached to an
    // `unknown` tells somebody their sign-in failed on the strength of a
    // question nobody answered.
    const others = [
      inspectProfileSession(profile.root, 'regular', {
        reader: readerReturning({ count: 0 }),
        browserRunning: true,
      }),
      inspectProfileSession(profile.root, 'regular', {
        reader: readerReturning({ count: 0 }),
      }),
      inspectProfileSession(profile.root, 'regular', {
        reader: readerReturning({ error: 'database is locked' }),
      }),
      inspectProfileSession(profile.root, 'regular', {
        reader: readerReturning({ count: 3 }),
        browserRunning: false,
      }),
    ];
    for (const probe of others) {
      const check = checkSignInSession('regular', probe);
      assert.equal(
        check.remedy,
        undefined,
        `a remedy was attached to ${probe.evidence}, which has not earned it`,
      );
    }
  } finally {
    profile.remove();
  }
});

test('the check never fails, on any evidence — a fresh install is not a fault', () => {
  // Every branch, walked, asserting the one property that governs all of
  // them. A check that failed here would make `broker doctor` exit non-zero
  // on a correct fresh installation.
  const evidences = ['session-present', 'no-session-found', 'no-profile', 'undetermined'] as const;
  for (const evidence of evidences) {
    const check = checkSignInSession('regular', { evidence, cookieCount: 0 });
    assert.notEqual(check.status, 'failed', `${evidence} was reported as a failure`);
  }
});

// ── The per-origin question ───────────────────────────────────────────────
//
// The tests above pin *does this profile hold a session at all*. These pin
// the question a caller asks before it navigates: *does it hold one for
// this site*. The same honesty rules apply — a positive is strong, a zero
// is weak, and a store held open by a running browser answers nothing —
// and the additions here are the ones the per-origin read brings of its
// own: the host matching is Chromium's rule and not this module's, an
// expired row is not a live session, and **a cookie value is never read,
// because the query does not name the column one lives in**.

/** A reader that records every call, so "the store was never opened" is assertable. */
function recordingReader(
  outcome: { readonly rows?: readonly StoredCookieRow[] } | { readonly error: string } = {},
): CookieStoreReader & {
  readonly calls: {
    readonly method: 'countCookies' | 'readCookieRows';
    readonly file: string;
    readonly hostKeys?: readonly string[];
  }[];
} {
  const calls: {
    method: 'countCookies' | 'readCookieRows';
    file: string;
    hostKeys?: readonly string[];
  }[] = [];
  return {
    calls,
    countCookies: (file) => {
      calls.push({ method: 'countCookies', file });
      return 'error' in outcome ? { error: outcome.error } : { count: 0 };
    },
    readCookieRows: (file, hostKeys) => {
      calls.push({ method: 'readCookieRows', file, hostKeys });
      return 'error' in outcome ? { error: outcome.error } : { rows: outcome.rows ?? [] };
    },
  };
}

/** A `expires_utc` for a moment given as Unix milliseconds. */
function epochOf(unixMs: number): number {
  return unixMs * 1000 + CHROMIUM_EPOCH_OFFSET_MICROSECONDS;
}

/** One row of the real store a test seeds, in the store's own terms. */
interface SeedRow {
  readonly name: string;
  readonly host_key: string;
  /** Unix milliseconds, or `0` for a session cookie. */
  readonly expiresAt: number;
  readonly value?: string;
  readonly encrypted?: Uint8Array;
  readonly secure?: 0 | 1;
  readonly httpOnly?: 0 | 1;
  readonly persistent?: 0 | 1;
}

/**
 * A real Chromium-shaped cookie store, built with the same library the
 * real reader uses, so the SQL, the candidate filter, the expiry cut and
 * the decoding are all exercised end to end rather than against a fake.
 *
 * The `value` and `encrypted_value` columns exist and carry whatever the
 * test seeds them with — the point of the shape is that the reader never
 * names them, and a test that seeds them can prove it.
 */
function writeRealCookieStore(directory: string, rows: readonly SeedRow[]): string {
  const file = path.join(directory, ...COOKIE_STORE_RELATIVE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  try {
    db.exec(
      `CREATE TABLE cookies (
         name TEXT NOT NULL DEFAULT '',
         host_key TEXT NOT NULL DEFAULT '',
         value TEXT NOT NULL DEFAULT '',
         encrypted_value BLOB NOT NULL DEFAULT (zeroblob(0)),
         path TEXT NOT NULL DEFAULT '/',
         expires_utc INTEGER NOT NULL DEFAULT 0,
         is_secure INTEGER NOT NULL DEFAULT 0,
         is_httponly INTEGER NOT NULL DEFAULT 0,
         is_persistent INTEGER NOT NULL DEFAULT 0
       )`,
    );
    const insert = db.prepare(
      'INSERT INTO cookies (name, host_key, value, encrypted_value, path, expires_utc, is_secure, is_httponly, is_persistent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const row of rows) {
      insert.run(
        row.name,
        row.host_key,
        row.value ?? '',
        row.encrypted ?? new Uint8Array(),
        '/',
        row.expiresAt === 0 ? 0 : epochOf(row.expiresAt),
        row.secure ?? 0,
        row.httpOnly ?? 0,
        row.persistent ?? 0,
      );
    }
  } finally {
    db.close();
  }
  return file;
}

test('THE ORIGIN IS READ AS A HOST, IN EVERY SHAPE A CALLER HOLDS', () => {
  // Table-driven: one row per shape, and the error rows assert the cause
  // fragment the reason quotes. The hosts are example.com and friends —
  // the repository's rule — and every accepted row is the lower-cased,
  // dot-free form the store keeps `host_key` in.
  const accepted: [unknown, string][] = [
    ['example.com', 'example.com'],
    ['www.example.com', 'www.example.com'],
    ['EXAMPLE.COM', 'example.com'],
    ['example.com.', 'example.com'],
    ['localhost', 'localhost'],
    ['127.0.0.1', '127.0.0.1'],
    ['localhost:3000', 'localhost'],
    ['example.com:8080', 'example.com'],
    ['https://example.com', 'example.com'],
    ['http://example.com/path?query=1#fragment', 'example.com'],
    ['https://example.com:8443/x', 'example.com'],
    ['  example.com  ', 'example.com'],
  ];
  for (const [origin, host] of accepted) {
    const parsed = parseOriginHost(origin);
    assert.ok(
      'host' in parsed,
      `${String(origin)} was not read as a host: ${JSON.stringify(parsed)}`,
    );
    assert.equal(parsed.host, host, `${String(origin)} resolved to the wrong host`);
  }

  const refused: [unknown, RegExp][] = [
    [undefined, /nothing was given/u],
    ['', /nothing was given/u],
    [42, /nothing was given/u],
    ['not a host', /not a hostname or a web address/u],
    ['ftp://example.com', /not ordinary web traffic/u],
    ['file:///placeholder', /not ordinary web traffic/u],
  ];
  for (const [origin, cause] of refused) {
    const parsed = parseOriginHost(origin);
    assert.ok('error' in parsed, `${String(origin)} was accepted as a host`);
    assert.match(parsed.error, cause, `${String(origin)} was refused for the wrong reason`);
  }
});

test('A SHAPELESS ORIGIN CONCLUDES NOTHING, AND THE STORE IS NEVER OPENED', () => {
  // **The physical side-effect half of the refusal rule**: a caller that
  // named no host gets `undetermined` with the reason, and the store was
  // not opened to produce it — not read-only, not at all. The call log is
  // the assertion; a response alone would prove nothing about what happened
  // underneath it.
  const profile = temporaryProfile('regular');
  try {
    writeCookieStore(profile.directory);
    for (const origin of [undefined, '', 'not a host', 'ftp://example.com']) {
      const reader = recordingReader();
      const probe = inspectProfileSessionsForOrigin(profile.root, 'regular', origin, {
        reader,
        browserRunning: false,
      });
      assert.equal(probe.evidence, 'undetermined', `${String(origin)} was not a non-answer`);
      assert.match(probe.reason ?? '', /could not be read as a host/u);
      assert.match(probe.reason ?? '', /No cookie store was opened/u);
      assert.equal(reader.calls.length, 0, `the store was opened for origin ${String(origin)}`);
      // The cookies field is absent, not empty: a list from a file that
      // was never opened reads as a measurement and is not one.
      assert.ok(
        !Object.prototype.hasOwnProperty.call(probe, 'cookies'),
        'cookies were reported from a store that was never opened',
      );
    }
  } finally {
    profile.remove();
  }
});

test('THE CANDIDATE LIST IS THE MATCHING RULE WRITTEN OUT', () => {
  // Pinned at the seam: the host_keys the read asks for, in full. The rule
  // is Chromium's — a row counts when its host_key, stripped of the leading
  // dot domain cookies carry, is the named host or a domain the named host
  // sits under — and **the host-only row of a subdomain is deliberately
  // absent**: `example.com` as a bare candidate under a `www.example.com`
  // query would answer with a cookie the browser never sends to www.
  const profile = temporaryProfile('regular');
  try {
    writeCookieStore(profile.directory);

    const apex = recordingReader();
    inspectProfileSessionsForOrigin(profile.root, 'regular', 'example.com', {
      reader: apex,
      browserRunning: false,
    });
    assert.deepEqual(apex.calls[0]?.hostKeys, ['example.com', '.example.com', '.com']);

    const sub = recordingReader();
    inspectProfileSessionsForOrigin(profile.root, 'regular', 'www.example.com', {
      reader: sub,
      browserRunning: false,
    });
    assert.deepEqual(sub.calls[0]?.hostKeys, [
      'www.example.com',
      '.www.example.com',
      '.example.com',
      '.com',
    ]);
  } finally {
    profile.remove();
  }
});

test('A REAL STORE ANSWERS THE PER-ORIGIN QUESTION, END TO END', () => {
  // The rows a real browser would have written, read by the real reader:
  // the SQL, the candidate filter, the expiry cut and the decoding are one
  // path here, and the assertions are about which rows came back and what
  // shape they arrived in.
  const profile = temporaryProfile('regular');
  try {
    writeRealCookieStore(profile.directory, [
      // A domain cookie for example.com and everything under it.
      { name: 'apex-domain', host_key: '.example.com', expiresAt: Date.now() + 86_400_000 },
      // A host-only cookie for the apex, which the browser does NOT send
      // to www — the wrong-host row this check must not confuse.
      { name: 'apex-hostonly', host_key: 'example.com', expiresAt: Date.now() + 86_400_000 },
      // A host-only cookie for www, and a domain cookie for www.
      { name: 'www-hostonly', host_key: 'www.example.com', expiresAt: Date.now() + 86_400_000 },
      { name: 'www-domain', host_key: '.www.example.com', expiresAt: Date.now() + 86_400_000 },
      // A session cookie: no expiry, and reported as null rather than a
      // magic number.
      { name: 'session', host_key: 'example.com', expiresAt: 0, persistent: 0 },
      // A row that expired yesterday. Not a live session.
      { name: 'expired', host_key: 'example.com', expiresAt: Date.now() - 86_400_000 },
      // A row for a host nobody asked about.
      { name: 'elsewhere', host_key: '.other-example.test', expiresAt: Date.now() + 86_400_000 },
    ]);

    // Asking about the apex: the domain cookie, the apex's host-only row
    // and the session cookie. Not the www rows, not the expired row, not
    // the other host.
    const apex = inspectProfileSessionsForOrigin(profile.root, 'regular', 'example.com', {
      browserRunning: false,
    });
    assert.equal(apex.evidence, 'session-present');
    assert.equal(apex.host, 'example.com');
    assert.deepEqual(
      apex.cookies?.map((cookie) => cookie.name).sort(),
      ['apex-domain', 'apex-hostonly', 'session'],
      'the apex answer counted the wrong rows',
    );
    const session = apex.cookies?.find((cookie) => cookie.name === 'session');
    assert.equal(session?.expires, null, 'a session cookie was not reported as having no expiry');
    assert.equal(session?.persistent, false);

    // Asking about www: the www rows and the domain cookie that covers
    // them — and the apex's host-only row is NOT among them, which is the
    // false positive this direction of the question must not produce.
    const sub = inspectProfileSessionsForOrigin(profile.root, 'regular', 'www.example.com', {
      browserRunning: false,
    });
    assert.equal(sub.evidence, 'session-present');
    assert.deepEqual(
      sub.cookies?.map((cookie) => cookie.name).sort(),
      ['apex-domain', 'www-domain', 'www-hostonly'],
      'the www answer counted a row the browser would not send to www',
    );

    // Asking about a host with nothing stored for it: the zero, with the
    // browser measured not running, is the negative — and it says it is
    // the absence of evidence rather than evidence of absence.
    const empty = inspectProfileSessionsForOrigin(profile.root, 'regular', 'nothing-like.test', {
      browserRunning: false,
    });
    assert.equal(empty.evidence, 'no-session-found');
    assert.deepEqual(empty.cookies, [], 'a genuine zero read should carry the empty list');
    assert.match(empty.reason ?? '', /absence of evidence/u);
  } finally {
    profile.remove();
  }
});

test('A COOKIE VALUE IS NEVER READ — THE KNOWN-STRING TEST, ON THIS PATH', () => {
  // §3.9's test, extended to the off-disk read: a known string is seeded
  // into both value columns, and it appears nowhere in the answer — not
  // truncated, not masked, absent. The shape assertion is the other half:
  // a cookie entry carries the §3.9 fields and no `value` key, so the
  // absence is structural rather than a redaction somebody could forget.
  const profile = temporaryProfile('regular');
  try {
    const secret = 'known-secret-cookie-value';
    writeRealCookieStore(profile.directory, [
      {
        name: 'session',
        host_key: 'example.com',
        expiresAt: Date.now() + 86_400_000,
        value: secret,
        encrypted: new TextEncoder().encode(secret),
      },
    ]);

    const probe = inspectProfileSessionsForOrigin(profile.root, 'regular', 'example.com', {
      browserRunning: false,
    });
    assert.equal(probe.evidence, 'session-present');
    const serialised = JSON.stringify(probe);
    assert.doesNotMatch(serialised, /known-secret-cookie-value/u, 'a cookie value left the module');

    const cookie = probe.cookies?.[0];
    assert.ok(cookie !== undefined);
    assert.deepEqual(Object.keys(cookie).sort(), [
      'expires',
      'host_key',
      'httpOnly',
      'name',
      'persistent',
      'secure',
    ]);
  } finally {
    profile.remove();
  }
});

test('THE REAL READER WRITES NOTHING: the store is byte-identical after a read', () => {
  // The contract `checks.ts` states for the doctor, asserted physically on
  // the per-origin path: the store is opened read-only, and a read leaves
  // every byte of it as it was. A store opened for writing can be migrated
  // by the opening process, and this assertion is what would catch it.
  const profile = temporaryProfile('regular');
  try {
    const file = writeRealCookieStore(profile.directory, [
      { name: 'session', host_key: 'example.com', expiresAt: Date.now() + 86_400_000 },
    ]);
    const before = fs.readFileSync(file);

    const probe = inspectProfileSessionsForOrigin(profile.root, 'regular', 'example.com', {
      browserRunning: false,
    });
    assert.equal(probe.evidence, 'session-present');

    const after = fs.readFileSync(file);
    assert.deepEqual(after, before, 'the read changed the store');
  } finally {
    profile.remove();
  }
});

test('THE REAL READER NEVER CREATES WHAT IS NOT THERE', () => {
  // `fileMustExist` is the write path's other door: an open without it
  // creates the file it was pointed at, and a check that created a cookie
  // store would be answering a question about a state it had just caused.
  // A missing store must come back as an error and leave nothing behind.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-session-'));
  try {
    const missing = path.join(root, 'Default', 'Network', 'Cookies');
    const outcome = realCookieStoreReader().readCookieRows(missing, ['example.com'], 0);
    assert.ok('error' in outcome, 'a missing store was answered as rows');
    assert.equal(fs.existsSync(missing), false, 'the reader created the store it was asked about');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('A CORRUPT STORE CONCLUDES NOTHING, AND SAYS WHY', () => {
  // Not a fake this time: the store file is real and unreadable — bytes
  // that are not a database — which is the state a half-written or
  // damaged store leaves, and the honest answer is `undetermined` with
  // the underlying cause quoted.
  const profile = temporaryProfile('regular');
  try {
    const file = path.join(profile.directory, ...COOKIE_STORE_RELATIVE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'this is not a database');

    const probe = inspectProfileSessionsForOrigin(profile.root, 'regular', 'example.com', {
      browserRunning: false,
    });
    assert.equal(probe.evidence, 'undetermined');
    assert.match(probe.reason ?? '', /could not be read/u);
  } finally {
    profile.remove();
  }
});

test('A STORE HELD OPEN BY A RUNNING BROWSER IS UNDETERMINED, WITH THE REASON STATED', () => {
  // The measured state, via the injected reader: a running browser holds
  // the store under an exclusive lock, and the answer is `undetermined`
  // naming the cause — never a confident empty, which is the reporter's
  // "looks healthy by row count" failure inverted.
  const profile = temporaryProfile('regular');
  try {
    writeCookieStore(profile.directory);
    const probe = inspectProfileSessionsForOrigin(profile.root, 'regular', 'example.com', {
      reader: recordingReader({ error: 'unable to open database file' }),
      browserRunning: true,
    });
    assert.equal(probe.evidence, 'undetermined');
    assert.match(probe.reason ?? '', /unable to open database file/u);
    assert.match(probe.reason ?? '', /running browser/u);
  } finally {
    profile.remove();
  }
});

test('THE ZERO BRANCHES KEEP THE WHOLE-PROBE HONESTY, PER ORIGIN', () => {
  // A zero for one host carries the same three meanings a zero for the
  // whole profile does, and the same rule decides: a live browser has not
  // necessarily flushed, nobody asked is not nobody running, and only a
  // measured not-running earns the negative.
  const profile = temporaryProfile('regular');
  try {
    writeCookieStore(profile.directory);

    const live = inspectProfileSessionsForOrigin(profile.root, 'regular', 'example.com', {
      reader: recordingReader(),
      browserRunning: true,
    });
    assert.equal(live.evidence, 'undetermined');
    assert.match(live.reason ?? '', /flush/iu);
    assert.equal(live.browserRunning, true);

    const unasked = inspectProfileSessionsForOrigin(profile.root, 'regular', 'example.com', {
      reader: recordingReader(),
    });
    assert.equal(unasked.evidence, 'undetermined');
    assert.notEqual(
      unasked.reason,
      live.reason,
      'the unasked case was given the running-browser explanation',
    );
    assert.doesNotMatch(unasked.reason ?? '', /Close the browser/u);
    assert.ok(
      !Object.prototype.hasOwnProperty.call(unasked, 'browserRunning'),
      'a browser-running measurement was reported that nobody supplied',
    );

    const measured = inspectProfileSessionsForOrigin(profile.root, 'regular', 'example.com', {
      reader: recordingReader(),
      browserRunning: false,
    });
    assert.equal(measured.evidence, 'no-session-found');
    assert.equal(measured.browserRunning, false);
    assert.match(measured.reason ?? '', /local storage|evidence/iu);
  } finally {
    profile.remove();
  }
});

test('THE PER-ORIGIN READ REPORTS THE PROFILE AND STORE GAPS AS THE WHOLE PROBE DOES', () => {
  // The same two gaps, the same sentences: no profile directory, and a
  // profile with no store at either known location. Neither concludes
  // anything about the world, and neither reports cookies from a file
  // that was never opened.
  const bareRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-session-'));
  try {
    const noProfile = inspectProfileSessionsForOrigin(bareRoot, 'regular', 'example.com', {
      browserRunning: false,
    });
    assert.equal(noProfile.evidence, 'no-profile');
    assert.ok(!Object.prototype.hasOwnProperty.call(noProfile, 'cookies'));

    const profile = temporaryProfile('regular');
    try {
      // A profile directory with no store file at either candidate layout.
      const noStore = inspectProfileSessionsForOrigin(profile.root, 'regular', 'example.com', {
        reader: recordingReader({
          rows: [
            {
              name: 'x',
              host_key: 'example.com',
              expires_utc: 0,
              is_persistent: 0,
              is_secure: 0,
              is_httponly: 0,
            },
          ],
        }),
        browserRunning: false,
      });
      assert.equal(noStore.evidence, 'undetermined');
      assert.match(noStore.reason ?? '', /Default\/Network\/Cookies/u);
      assert.ok(!Object.prototype.hasOwnProperty.call(noStore, 'cookies'));
    } finally {
      profile.remove();
    }
  } finally {
    fs.rmSync(bareRoot, { recursive: true, force: true });
  }
});

test('THE EXPIRY DECODE IS THE CHROMIUM EPOCH, AND A KNOWN MOMENT COMES BACK KNOWN', () => {
  // One second after the Unix epoch, expressed the way the store counts
  // it: **the literal**, microseconds since 1601 — not the module's own
  // constant added to a second, which would pass even if the constant were
  // wrong, because both sides would move together. The decode must turn
  // this exact integer into this exact instant.
  //
  // The row arrives through the injected reader rather than a real store,
  // because the instant is 1970 and the real reader's expiry cut would
  // — correctly — refuse to count it.
  const profile = temporaryProfile('regular');
  try {
    writeCookieStore(profile.directory);
    const probe = inspectProfileSessionsForOrigin(profile.root, 'regular', 'example.com', {
      reader: recordingReader({
        rows: [
          {
            name: 'known',
            host_key: 'example.com',
            // 11644473601000000 = 11644473600000000 (1601 → 1970, in µs)
            // + 1000000 (one second).
            expires_utc: 11_644_473_601_000_000,
            is_persistent: 1,
            is_secure: 1,
            is_httponly: 0,
          },
        ],
      }),
      browserRunning: false,
    });
    assert.equal(probe.cookies?.[0]?.expires, '1970-01-01T00:00:01.000Z');
    assert.equal(probe.cookies?.[0]?.persistent, true);
    assert.equal(probe.cookies?.[0]?.secure, true);
    assert.equal(probe.cookies?.[0]?.httpOnly, false);
  } finally {
    profile.remove();
  }
});
