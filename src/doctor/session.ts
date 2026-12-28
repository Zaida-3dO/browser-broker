import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import type { BrowserId } from '../browser/driver.ts';
import { profileDirectory } from '../browser/discovery.ts';

/**
 * Whether the signed-in browser's profile **looks** signed in.
 *
 * ── The question, and why it is worth answering without a browser ───────
 *
 * A person signs in by hand exactly once (`SCHEMA.md` §5.5.1) and then has no
 * way to confirm it took. Opening a browser to look is the obvious answer and
 * is a bad one: `broker doctor` **reports and changes nothing**, and a check
 * that launched a browser against the profile would be a check that could
 * itself take the profile's lock — reporting a fault it had just caused, on
 * an installation that was fine a moment earlier.
 *
 * So this reads files, and the whole design problem is that **the obvious
 * observable does not work**.
 *
 * ── What was measured, because the obvious check always passes ──────────
 *
 * Two profiles were built with a real browser: one where nothing was ever
 * visited, and one where a session cookie was set and the browser was closed
 * cleanly. Then every candidate observable was compared.
 *
 * | Observable | Fresh profile | Signed-in profile | Distinguishes? |
 * |---|---|---|---|
 * | `Default/Network/Cookies` exists | **yes** | yes | **no** |
 * | its size on disk | **20480 bytes** | 20480 bytes | **no** |
 * | rows in its `cookies` table | **0** | **1** | **yes** |
 *
 * **The file is created on first run whether or not anything is stored in
 * it.** So `existsSync` — the check anyone reaches for first, and the one this
 * module would have shipped without the measurement — is a check that
 * **cannot fail**. It would report every fresh install as signed in, which is
 * the exact failure the house standard names: a check that claims what it
 * cannot see. The size is no better, because SQLite allocates its pages up
 * front.
 *
 * The row count is the observable that carries the fact, so it is the one
 * this reads.
 *
 * ── The two things this deliberately does not claim ─────────────────────
 *
 * Both are reported as `unknown` with the reason rather than being guessed
 * at, because an `unknown` that says why beats a confident wrong answer.
 *
 * 1. **A running browser has not necessarily written its cookies down.**
 *    Measured: with the browser ended abruptly, the signed-in profile read
 *    **zero rows** — identical to the fresh one. The store is flushed on a
 *    clean shutdown, so a count taken while a browser is live is a count of
 *    what has been flushed so far and not of what the session holds. Reading
 *    zero in that state means *cannot tell yet*, never *not signed in*.
 * 2. **Cookies are one carrier of a session, not the only one.** A site that
 *    keeps its session in local storage or a token in IndexedDB leaves this
 *    table empty while being perfectly signed in. So a positive result is
 *    strong and a zero result is weak, and they are reported asymmetrically
 *    for that reason.
 *
 * **This is positive-evidence-only, in exactly the way `profileLockLooksHeld`
 * is**, and for the same reason: finding rows means a session was stored;
 * finding none means no evidence was found, which is not the same as evidence
 * of absence.
 */

/**
 * Where a Chromium profile keeps its cookies.
 *
 * **Measured rather than assumed, and the obvious guess is wrong.** It is not
 * `Default/Cookies` — that path does not exist in a profile this service
 * creates. The store sits under the network directory, and a check pointed at
 * the wrong path would report every profile as unreadable.
 *
 * Kept as the name of the layout this service's own profiles use. The check
 * itself walks {@link COOKIE_STORE_CANDIDATES}, because one machine's layout
 * is not the only real one.
 */
export const COOKIE_STORE_RELATIVE: readonly string[] = ['Default', 'Network', 'Cookies'];

/**
 * Every layout a Chromium cookie store is known to use, newest first.
 *
 * ── Why this is a list and not the single path above ────────────────────
 *
 * Chromium keeps the cookie store under `Default/Network/` from M96 onward
 * and directly under `Default/` before it. Both layouts are real and both are
 * in use: which one a profile has depends on the Chromium version that built
 * it, and a profile carried across the boundary keeps what it had. A check
 * that knows only one
 * of them does not report "I looked in one place"; it reports **the profile
 * has never been used**, which is a statement about the world drawn from a
 * statement about one path. That is the defect this list exists to fix, and
 * it was found by somebody whose profile kept the pre-M96 layout while being
 * perfectly signed in.
 *
 * **Order is the semantics.** The first candidate that exists wins, and the
 * rest are not read. A migrated profile can hold both files — the modern one
 * live and the legacy one left behind, usually empty — so summing them would
 * count a single store twice and reading the legacy one first would answer
 * from the stale half.
 *
 * **Deliberately not a glob over `Profile *`.** This service always launches
 * the default profile (`SCHEMA.md` §1.2), so a numbered profile directory is
 * not a state it can produce; searching for one would be a check answering a
 * question nobody asked, and a stray directory would make it answer wrongly.
 */
export const COOKIE_STORE_CANDIDATES: readonly (readonly string[])[] = [
  ['Default', 'Network', 'Cookies'],
  ['Default', 'Cookies'],
];

/** What the profile inspection concluded. */
export type SessionEvidence =
  /** Cookies are stored: something was signed in and written down. */
  | 'session-present'
  /** The profile exists and holds no stored cookies. */
  | 'no-session-found'
  /** The profile has not been created yet. */
  | 'no-profile'
  /** There is a profile and the question could not be answered. */
  | 'undetermined';

/**
 * The microseconds between the Chromium epoch (1601-01-01) and the Unix
 * epoch (1970-01-01), which is what `expires_utc` is counted from.
 *
 * **The magnitude is worth knowing before it is trusted.** Values of this
 * counter run to about 1.3 × 10^16 — past the range a JavaScript number
 * holds exactly (2^53 ≈ 9.0 × 10^15) by a factor of about one and a half —
 * so a value read out of the store is within a couple of *microseconds* of
 * the integer SQLite holds. That is an error four orders of magnitude below
 * the millisecond precision this module reports, and invisible in every
 * comparison it is used for. The comparison itself happens inside SQLite,
 * where the column is an exact 64-bit integer.
 */
export const CHROMIUM_EPOCH_OFFSET_MICROSECONDS = 11_644_473_600_000_000;

/**
 * One row of the cookie store, as metadata: the columns a sign-in question
 * needs and nothing else.
 *
 * **The store's value columns are not in this shape, and the query that
 * fills it does not name them.** `value` and `encrypted_value` are the only
 * encrypted or credential-bearing columns there are, and a `SELECT` that
 * never names them cannot return them however the table grows (§3.9: names,
 * domains, expiries and flags — never values; §7.1 `read.cookies_no_values`
 * is a shape, not a refusal).
 */
export interface StoredCookieRow {
  readonly name: string;
  readonly host_key: string;
  /** Chromium epoch: microseconds since 1601. `<= 0` is a session cookie. */
  readonly expires_utc: number;
  readonly is_persistent: number;
  readonly is_secure: number;
  readonly is_httponly: number;
}

/**
 * A stored cookie as the §3.9 shape: name, origin, expiry and flags — and
 * structurally no value, the same promise the live read makes.
 *
 * `expires` is `null` for a session cookie — the same distinction the live
 * path draws, where `real.ts` decodes the automation library's negative
 * expiry into a null rather than leaving a magic number; here the store's
 * own marker for "no expiry" is `expires_utc <= 0`. A persistent cookie
 * carries its expiry as an ISO string.
 */
export interface CookieMetadata {
  readonly name: string;
  readonly host_key: string;
  readonly expires: string | null;
  readonly persistent: boolean;
  readonly secure: boolean;
  readonly httpOnly: boolean;
}

/**
 * What the per-origin inspection concluded.
 *
 * The evidence vocabulary is the whole-profile probe's, on purpose: the two
 * questions — *does this profile hold a session at all* and *does it hold
 * one for this site* — are answered from the same store with the same
 * honesty rules, and a caller that has learned one has learned both.
 */
export interface OriginSessionProbe {
  readonly evidence: SessionEvidence;
  /**
   * The host the answer is about: normalized — lower-case, no trailing dot
   * — when the origin named one, and the caller's own trimmed string when
   * it did not, so the reason can be checked against what was received.
   */
  readonly host: string;
  /**
   * Whether a browser was measured to be running against this profile.
   *
   * **Absent whenever nobody asked**, which is the same three-valued
   * convention {@link InspectOptions.browserRunning} keeps: a `false` here
   * licenses the negative verdict and must be a measurement, not a default.
   */
  readonly browserRunning?: boolean | undefined;
  /**
   * The stored cookies for this host, as metadata.
   *
   * **Present whenever the store was opened and read, absent otherwise** —
   * the same rule {@link SessionProbe.cookieCount} keeps, in the shape that
   * carries more: an empty list from a file that was never opened reads as
   * a measurement and is not one.
   */
  readonly cookies?: readonly CookieMetadata[];
  /** Which candidate layout the store was found at. Relative, never absolute. */
  readonly storeRelativePath?: string;
  /** Why the answer is not a plain yes or no. Always set when it is not. */
  readonly reason?: string;
}

export interface SessionProbe {
  readonly evidence: SessionEvidence;
  /**
   * How many stored cookies were counted, when counting was possible.
   *
   * **Absent whenever no store was opened.** A zero set on a branch that
   * never found a file to read reads as a measurement and is not one, which
   * is the same overstatement in a number that prose can make in words.
   */
  readonly cookieCount?: number;
  /**
   * Which candidate layout the store was found at, relative to the profile
   * directory.
   *
   * Reported because naming the file is what lets somebody check the answer
   * against their own machine. A verdict about a profile that does not say
   * which path it read leaves a person with no way to tell a real negative
   * from a check looking in the wrong place. **Relative, never absolute**:
   * §1.7a's rule is that no absolute path is stored or emitted.
   */
  readonly storeRelativePath?: string;
  /** Why the answer is not a plain yes or no. Always set when it is not. */
  readonly reason?: string;
}

/** Reading a SQLite file without adding a way for this module to write one. */
export interface CookieStoreReader {
  /**
   * Count the rows in the cookie store, or report why it could not be read.
   *
   * Injected so the failure branches are reachable by a test: a locked store
   * and a corrupt one are real states this has to report honestly, and
   * neither can be produced portably.
   */
  readonly countCookies: (file: string) => { readonly count: number } | { readonly error: string };
  /**
   * Read the metadata rows for one host, or report why the store could not
   * be read.
   *
   * `hostKeys` is the candidate set {@link hostKeyCandidates} derives from
   * the host the caller named — the filter is part of the read, not a pass
   * over everything followed by a comparison, because the question is about
   * one host and the store can hold rows for thousands. `nowUtc` is the
   * same Chromium-epoch clock {@link StoredCookieRow.expires_utc} is
   * counted from, and rows that expired before it do not come back: an
   * expired row is not a live session, and counting one would answer the
   * reporter's question with the stale profile's own leftovers.
   *
   * The same injection reason as {@link countCookies}: the locked and
   * corrupt branches have to be reachable by a test, and neither is
   * portable.
   */
  readonly readCookieRows: (
    file: string,
    hostKeys: readonly string[],
    nowUtc: number,
  ) => { readonly rows: readonly StoredCookieRow[] } | { readonly error: string };
}

/**
 * The real reader: opens the store **read-only** and reads.
 *
 * Read-only is not a precaution, it is the contract — `checks.ts` promises
 * the doctor changes nothing, and a cookie store opened for writing can be
 * migrated by the opening process. Opening a browser's own store read-write
 * to ask a question would be able to damage the one thing this whole command
 * exists to protect.
 *
 * **The query names metadata columns and nothing else.** There is no
 * `SELECT *` here to grow a value column into an answer later; the column
 * list is the §3.9 shape written as SQL.
 */
export function realCookieStoreReader(): CookieStoreReader {
  return {
    countCookies: (file) => {
      try {
        const db = new Database(file, { readonly: true, fileMustExist: true });
        try {
          const row = db.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM cookies').get();
          return { count: row?.n ?? 0 };
        } finally {
          db.close();
        }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
    readCookieRows: (file, hostKeys, nowUtc) => {
      try {
        const db = new Database(file, { readonly: true, fileMustExist: true });
        try {
          const placeholders = hostKeys.map(() => '?').join(', ');
          // The expiry cut happens here rather than in JavaScript because
          // the column is an exact 64-bit integer in SQLite and a rounded
          // double out of it — the comparison belongs where the precision
          // is. `expires_utc <= 0` is the session-cookie case: no expiry,
          // so never expired.
          const rows = db
            .prepare<unknown[], StoredCookieRow>(
              `SELECT name, host_key, expires_utc, is_persistent, is_secure, is_httponly
               FROM cookies
               WHERE host_key IN (${placeholders})
                 AND (expires_utc <= 0 OR expires_utc > ?)`,
            )
            .all(...hostKeys, nowUtc);
          return { rows };
        } finally {
          db.close();
        }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

export interface InspectOptions {
  readonly reader?: CookieStoreReader;
  /**
   * Whether a browser is live against this profile.
   *
   * Supplied by the caller because it is the discovery check's answer and
   * this module does not reach a browser. It changes the **meaning of a zero
   * count**, which is the whole reason it is a parameter: see the note on
   * flushing in this module's header.
   *
   * **Three-valued on purpose, and `undefined` is the important one.** A
   * `boolean` cannot say *nobody asked*, so it collapses that state into
   * `false` — and a `false` here is what licenses the negative verdict. That
   * collapse is exactly how this check came to report a confident "no browser
   * has ever run against this profile" on installations where no caller had
   * supplied the probe at all: the report was not measuring a browser, it was
   * reading a default. Only a measured `false` earns the negative now.
   */
  readonly browserRunning?: boolean | undefined;
}

/**
 * The first candidate cookie store that exists, or nothing.
 *
 * Returns the relative form alongside the absolute one because the probe
 * reports the relative path and the reader needs the absolute; deriving the
 * relative half back out of the absolute one later would be a second place
 * for the two to disagree.
 */
function findCookieStore(directory: string):
  | {
      readonly file: string;
      readonly relative: string;
      readonly alsoPresent: readonly string[];
    }
  | undefined {
  const found = COOKIE_STORE_CANDIDATES.map((candidate) => ({
    file: path.join(directory, ...candidate),
    relative: candidate.join('/'),
  })).filter((candidate) => fs.existsSync(candidate.file));

  const first = found[0];
  if (first === undefined) {
    return undefined;
  }

  return {
    file: first.file,
    relative: first.relative,
    alsoPresent: found.slice(1).map((candidate) => candidate.relative),
  };
}

/**
 * What the profile and store search found, before any store is opened.
 *
 * Both inspections — the whole-profile count and the per-origin read —
 * begin with the same two questions, and the sentences they answer them
 * with are the same sentences. A second copy of either would be a second
 * place for the two to disagree about what a missing profile or a missing
 * store means, which is the drift this module's own comments exist to
 * prevent.
 */
type StoreSearch =
  | { readonly kind: 'no-profile'; readonly reason: string }
  | { readonly kind: 'no-store'; readonly reason: string }
  | {
      readonly kind: 'found';
      readonly file: string;
      readonly relative: string;
      readonly alsoNote: string;
    };

function searchProfileStore(directory: string): StoreSearch {
  let profilePresent: boolean;
  try {
    profilePresent = fs.statSync(directory).isDirectory();
  } catch {
    profilePresent = false;
  }

  if (!profilePresent) {
    return {
      kind: 'no-profile',
      reason:
        'No profile directory. It is created by the setup handshake on the next spawn, and nobody has signed in against it.',
    };
  }

  const store = findCookieStore(directory);
  if (store === undefined) {
    // **A statement about the record, not about the world.** The previous
    // wording here said the browser had never written a store and that no
    // browser had run against the profile — two claims that a missing file
    // does not support. The file's location varies by Chromium version, and
    // a profile keeping its store somewhere neither candidate names is
    // indistinguishable from one that has genuinely never been used. So this
    // reports what was looked for and where, and concludes nothing.
    return {
      kind: 'no-store',
      reason: `No cookie store was found at either known location (${COOKIE_STORE_CANDIDATES.map((candidate) => candidate.join('/')).join(' or ')}). Chromium has kept the store in different places across versions, so a profile holding one elsewhere would look exactly like this; nothing is concluded about whether a session exists.`,
    };
  }

  // Said on every branch of both inspections that reports an outcome,
  // because the whole value of naming the file is that a reader can go and
  // look at the same one.
  const alsoNote =
    store.alsoPresent.length === 0
      ? ''
      : ` A store is also present at ${store.alsoPresent.join(' and ')}; it is left unread, because a profile migrated between layouts holds both and adding the two together would count one store twice.`;

  return {
    kind: 'found',
    file: store.file,
    relative: store.relative,
    alsoNote,
  };
}

/**
 * Inspect one profile and say what the evidence supports.
 *
 * Every branch that cannot answer says so and says why. There is no branch
 * that returns `no-session-found` on evidence that would also be produced by
 * a signed-in profile.
 */
export function inspectProfileSession(
  profileRoot: string,
  browser: BrowserId,
  options: InspectOptions = {},
): SessionProbe {
  const found = searchProfileStore(profileDirectory(profileRoot, browser));

  if (found.kind === 'no-profile') {
    return { evidence: 'no-profile', reason: found.reason };
  }

  if (found.kind === 'no-store') {
    // No `cookieCount`: a count from a file that was never opened is a
    // measurement that did not happen, and reporting `0` would re-tell in a
    // number the same overstatement the prose above just removed.
    return { evidence: 'undetermined', reason: found.reason };
  }

  const reader = options.reader ?? realCookieStoreReader();
  const outcome = reader.countCookies(found.file);

  if ('error' in outcome) {
    return {
      evidence: 'undetermined',
      storeRelativePath: found.relative,
      reason: `The cookie store at ${found.relative} could not be read (${outcome.error}). A store held open by a running browser is the ordinary cause; nothing is concluded from a read that did not happen.${found.alsoNote}`,
    };
  }

  if (outcome.count > 0) {
    return {
      evidence: 'session-present',
      cookieCount: outcome.count,
      storeRelativePath: found.relative,
      ...(found.alsoNote === '' ? {} : { reason: found.alsoNote.trim() }),
    };
  }

  // Zero. The one branch where the honest answer depends on something else,
  // because a live browser has not necessarily flushed yet — measured, and
  // the reason this parameter exists.
  if (options.browserRunning === true) {
    return {
      evidence: 'undetermined',
      cookieCount: 0,
      storeRelativePath: found.relative,
      reason: `The stored cookie count at ${found.relative} is zero and a browser is running against this profile. A browser writes its cookies down when it shuts down cleanly, so a zero read while one is live means the store has nothing flushed yet rather than that nobody is signed in. Close the browser and ask again.${found.alsoNote}`,
    };
  }

  // **Nobody measured whether a browser is live, so the zero cannot be read.**
  // A zero means *nothing flushed yet* when a browser is running and *no
  // session stored* when one is not, and those are opposite answers. With the
  // question unasked there is no ground to pick between them, and picking the
  // negative — which is what a defaulted `false` silently did — turns an
  // unasked question into a verdict against the person's installation.
  if (options.browserRunning === undefined) {
    return {
      evidence: 'undetermined',
      cookieCount: 0,
      storeRelativePath: found.relative,
      reason: `The stored cookie count at ${found.relative} is zero, and nothing established whether a browser is running against this profile. A zero means the store has nothing flushed yet while a browser is live, and means no session is stored once one has exited — so without that answer the count does not distinguish the two.${found.alsoNote}`,
    };
  }

  return {
    evidence: 'no-session-found',
    cookieCount: 0,
    storeRelativePath: found.relative,
    reason: `The profile has a cookie store at ${found.relative}, no browser is running against it, and it holds no cookies. That is what a profile nobody has signed into looks like — though a site that keeps its session only in local storage would look the same, so this is the absence of evidence rather than evidence of absence.${found.alsoNote}`,
  };
}

// ── The per-origin question ────────────────────────────────────────────────
//
// The inspection above answers *does this profile hold a session at all*.
// The one below answers the question a caller actually asks before it
// navigates: *does this profile hold a session for **this site***. The
// difference is the whole of a feedback report — a wiped profile still
// carries rows, and an unexpired row for the wrong host is the most common
// way a lane goes bad, because navigating a stale profile is what destroys
// the leftovers. A row count cannot tell those two apart; a read filtered
// by host can.
//
// **This is the cold pre-claim case, and says so.** The store is read off
// disk, with no browser launched and no navigation — the same design
// constraint the module header states for the count, and the same measured
// fact behind it: a running browser holds the store under an exclusive
// lock, so an off-disk answer exists exactly when the browser is stopped.
// That is the state a caller asking *before it navigates* is in, and it is
// not a limitation this module can work around rather than state.

/**
 * The origin a caller named, as the host this check reads for.
 *
 * ── Two shapes are accepted, because the caller holds one or the other ───
 *
 * A chat deciding whether to navigate holds a **URL**; a person or a script
 * naming a site often holds just the **hostname**. Both are read: an
 * address is parsed for its host — scheme, port, path and query dropped,
 * because none of them is part of what a cookie is keyed by — and anything
 * that is not an address is read as a hostname. A port is stripped from a
 * bare `host:port` for the same reason, and the URL parser's own output
 * arrives lower-cased and punycoded, which is the form Chromium keeps
 * `host_key` in.
 *
 * ── What a shapeless origin is, and what it is not ───────────────────────
 *
 * An origin that is neither — empty, a scheme that is not ordinary web
 * traffic, nothing shaped like a hostname — comes back as an error rather
 * than a host. **It is not a refusal of the call**: the answer is
 * `undetermined` with the reason, the shape every cannot-answer branch of
 * this module uses, because an `unknown` that says why beats a confident
 * wrong answer about a host that cannot exist. What it is, is the absence
 * of a host to look for: **no store is opened**, and the reason says so.
 *
 * The hostname shape check is permissive on purpose — every character a
 * hostname can hold, and no opinion about whether the host exists. Whether
 * a permissive host finds rows is the store's answer to give, honestly; a
 * stricter gate here would refuse hosts this check could perfectly well
 * read, and the direction a guard must not err in is toward answering
 * about a host nobody named.
 */
export function parseOriginHost(
  origin: unknown,
): { readonly host: string } | { readonly error: string } {
  if (typeof origin !== 'string' || origin.trim() === '') {
    return { error: 'nothing was given' };
  }

  const trimmed = origin.trim();
  let candidate = trimmed.toLowerCase();

  // A trailing dot is the root label written out, and the store never holds
  // one. A port is not part of what a cookie is keyed by, so `host:port` is
  // read as `host` — but only where what remains is shaped like a hostname,
  // so that a real address falls through to the parser instead.
  candidate = candidate.replace(/\.$/u, '').replace(/:\d{1,5}$/u, '');
  if (/^[a-z0-9.-]+$/u.test(candidate)) {
    return { host: candidate };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: 'it is not a hostname or a web address' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: `the address uses "${parsed.protocol}", which is not ordinary web traffic` };
  }
  if (parsed.hostname === '') {
    return { error: 'the address names no host' };
  }
  return { host: parsed.hostname };
}

/**
 * The `host_key` values a stored row can carry and still be a cookie for
 * this host.
 *
 * ── The matching rule, which is Chromium's and not this module's ─────────
 *
 * Chromium stores a domain cookie under a **leading dot** — `.example.com`
 * — and a host-only cookie under the host itself — `example.com`. A row is
 * a cookie for the host `H` when its host_key, stripped of that dot, is a
 * domain `D` with `H === D` or `H` sitting under `D` (`www.example.com`
 * ends with `.example.com`). So the rows that can answer for `H` are:
 *
 * - the host-only row for `H` itself, and
 * - the dotted row for `H` and for every domain `H` sits under.
 *
 * **The host-only row of a subdomain is deliberately absent.** A host-only
 * cookie for `www.example.com` is not sent to `example.com`, and counting
 * one there would answer the caller's question with a cookie the browser
 * would never send — a wrong-host row passing for a session, which is the
 * exact confusion this check exists to end.
 *
 * This is the off-disk form of the question the live read asks: `browser_read
 * what=cookies` hands back the cookies the browsing context would send to
 * the page's address, and the browser does this matching itself. Asking the
 * same way here is what keeps the two routes' answers about the same jar
 * the same jar.
 */
export function hostKeyCandidates(host: string): readonly string[] {
  const labels = host.split('.');
  const candidates = [host];
  for (let start = 0; start < labels.length; start += 1) {
    candidates.push(`.${labels.slice(start).join('.')}`);
  }
  return candidates;
}

/**
 * One stored row as the §3.9 shape: the epoch decoded, the flags as
 * booleans, and no value anywhere — the row type does not carry one, so
 * there is no step here at which one could appear.
 *
 * `expires_utc <= 0` is the session-cookie case — no expiry, so never
 * expired — and is reported as `null`, the same distinction the live path
 * draws rather than leaving a magic number for a reader to decode.
 */
function decodeCookieRow(row: StoredCookieRow): CookieMetadata {
  return {
    name: row.name,
    host_key: row.host_key,
    expires:
      row.expires_utc <= 0
        ? null
        : new Date((row.expires_utc - CHROMIUM_EPOCH_OFFSET_MICROSECONDS) / 1000).toISOString(),
    persistent: row.is_persistent !== 0,
    secure: row.is_secure !== 0,
    httpOnly: row.is_httponly !== 0,
  };
}

/**
 * Does this profile hold a session for this host?
 *
 * The same evidence vocabulary and the same honesty rules as
 * {@link inspectProfileSession}, applied to one host: a positive is strong
 * (rows were stored and have not expired), a zero is weak (a site that
 * keeps its session in local storage leaves this table empty while being
 * perfectly signed in, and a live browser has not necessarily flushed), and
 * every branch that cannot answer says so and says why.
 *
 * **The origin is taken raw, and the parse is part of the answer.** A
 * caller that named no host gets `undetermined` with the reason and the
 * store never opened — there is no host to look for, and a count from a
 * question nobody could ask is the measurement-that-did-not-happen this
 * module has already removed from its prose once.
 */
export function inspectProfileSessionsForOrigin(
  profileRoot: string,
  browser: BrowserId,
  origin: unknown,
  options: InspectOptions = {},
): OriginSessionProbe {
  const running = options.browserRunning;
  const runningNote = running === undefined ? {} : { browserRunning: running };

  const parsed = parseOriginHost(origin);
  if ('error' in parsed) {
    return {
      evidence: 'undetermined',
      host: typeof origin === 'string' ? origin.trim().slice(0, 120) : '',
      ...runningNote,
      reason:
        `The origin could not be read as a host (${parsed.error}). Pass a hostname like ` +
        `example.com, or an ordinary web address — http:// or https:// — and this answers ` +
        `about that host and every domain under it. No cookie store was opened: with no host ` +
        `named there was nothing to look for.`,
    };
  }

  const host = parsed.host;
  const found = searchProfileStore(profileDirectory(profileRoot, browser));

  if (found.kind === 'no-profile') {
    return { evidence: 'no-profile', host, ...runningNote, reason: found.reason };
  }

  if (found.kind === 'no-store') {
    // No `cookies`: an empty list from a file that was never opened reads
    // as a measurement and is not one — the rule `SessionProbe.cookieCount`
    // keeps, in the shape that carries more.
    return { evidence: 'undetermined', host, ...runningNote, reason: found.reason };
  }

  const reader = options.reader ?? realCookieStoreReader();
  const outcome = reader.readCookieRows(
    found.file,
    hostKeyCandidates(host),
    // The same clock `expires_utc` is counted from, so the expiry cut the
    // query applies is the caller's now and not the store's idea of it.
    Date.now() * 1000 + CHROMIUM_EPOCH_OFFSET_MICROSECONDS,
  );

  if ('error' in outcome) {
    return {
      evidence: 'undetermined',
      host,
      ...runningNote,
      storeRelativePath: found.relative,
      reason: `The cookie store at ${found.relative} could not be read (${outcome.error}). A store held open by a running browser is the ordinary cause; nothing is concluded from a read that did not happen.${found.alsoNote}`,
    };
  }

  const cookies = outcome.rows.map(decodeCookieRow);

  if (cookies.length > 0) {
    return {
      evidence: 'session-present',
      host,
      ...runningNote,
      cookies,
      storeRelativePath: found.relative,
      ...(found.alsoNote === '' ? {} : { reason: found.alsoNote.trim() }),
    };
  }

  // Zero. The same three branches the whole-profile probe has, because the
  // same measured facts decide them: a live browser has not necessarily
  // flushed, and nobody asked is not nobody running.
  if (running === true) {
    return {
      evidence: 'undetermined',
      host,
      browserRunning: true,
      cookies,
      storeRelativePath: found.relative,
      reason: `The cookie store at ${found.relative} holds no unexpired cookie for ${host}, and a browser is running against this profile. A browser writes its cookies down when it shuts down cleanly, so a zero read while one is live means the store has nothing flushed yet rather than that this site has no session. Close the browser and ask again.${found.alsoNote}`,
    };
  }

  if (running === undefined) {
    return {
      evidence: 'undetermined',
      host,
      cookies,
      storeRelativePath: found.relative,
      reason: `The cookie store at ${found.relative} holds no unexpired cookie for ${host}, and nothing established whether a browser is running against this profile. A zero means the store has nothing flushed yet while a browser is live, and means no session for this site is stored once one has exited — so without that answer the count does not distinguish the two.${found.alsoNote}`,
    };
  }

  return {
    evidence: 'no-session-found',
    host,
    browserRunning: false,
    cookies,
    storeRelativePath: found.relative,
    reason: `The profile has a cookie store at ${found.relative}, no browser is running against it, and it holds no unexpired cookie for ${host}. That is what a profile with no session for this site looks like — though a site that keeps its session only in local storage would look the same, so this is the absence of evidence rather than evidence of absence.${found.alsoNote}`,
  };
}
