import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';

import { StartupRefusal } from '../errors.ts';
import { parseHostEntries } from './environment.ts';
import type { Environment } from './environment.ts';

/**
 * The act-site list, asked **at each decision** rather than carried from
 * startup.
 *
 * The fence is a list of hosts an attached browser may be acted on, and every
 * door that enforces it — the service's, the session's, the download's —
 * asks this function for the list at the moment it decides. The answer is the
 * startup floor (`BROKER_ATTACHED_ACT_SITES`) **plus** whatever the files named
 * by `BROKER_ATTACHED_ACT_SITES_FILE` and
 * `BROKER_ATTACHED_ACT_SITES_EXTRA_FILE` hold right now (each judged alone), so an operator's edit
 * reaches the next claim or act with no restart and no tool an agent could
 * call (`DECISIONS.md` §13q).
 *
 * ── The file's format ───────────────────────────────────────────────────
 *
 * One entry per line, or several separated by commas. `#` starts a comment
 * that runs to the end of its line, and blank lines are ignored. An entry is
 * judged by exactly the rules the environment variable is judged by (an exact
 * host, or a `*.`-prefixed wildcard that does not cover its apex), because
 * both spellings go through one parser.
 *
 * ── What a bad file does: nothing, and never more ───────────────────────
 *
 * A file that is missing, unreadable, too large, or holds **one** malformed
 * line contributes **no entries at all**; the startup floor still applies.
 * Taking the good lines of a half-broken file would make the fence depend on
 * where an operator stopped typing, and a fence that widens on a typo is the
 * one failure this must not have. The first bad line's number is logged once
 * per state of the file — not on every call, which would be a line per tool
 * call — and the line's content is not echoed.
 *
 * ── What it costs ───────────────────────────────────────────────────────
 *
 * One `stat` per file per decision. A file is read and parsed again only when its
 * modification time, change time or size is not what the last parse saw.
 * There is no watcher and no timer: nothing runs between decisions.
 */
export type ActSiteSource = () => readonly string[];

/** What a door is handed: a source, or a fixed list (which is a source that never changes). */
export type ActSiteInput = ActSiteSource | readonly string[];

/**
 * The list as it stands at this decision. Called **once per decision at each
 * door** — never held across calls, which is the whole difference between a
 * source and a snapshot. Absent is empty, which is acting off.
 */
export function resolveActSites(input: ActSiteInput | undefined): readonly string[] {
  if (input === undefined) return [];
  return typeof input === 'function' ? input() : input;
}

/** The largest file this will parse, in bytes: a list of hosts, not a document. */
export const ACT_SITES_FILE_MAX_BYTES = 64 * 1_024;

const FILE_LABEL = 'The act-sites file';
const FILE_UNIT = 'hosts like example.com or *.-prefixed wildcard domains';

/** What reading one file's text came to. */
export type ActSiteFileParse =
  | { readonly ok: true; readonly entries: readonly string[] }
  | { readonly ok: false; readonly line: number };

/**
 * Read the file's text as a list of host entries, or say which line broke it.
 *
 * Pure: no filesystem, so a table can drive it. The first bad line wins; a
 * file with any bad line yields no entries.
 */
export function parseActSiteFile(text: string): ActSiteFileParse {
  const entries: string[] = [];
  const lines = text.split(/\r\n|\n|\r/u);
  for (const [index, raw] of lines.entries()) {
    const hash = raw.indexOf('#');
    const line = (hash === -1 ? raw : raw.slice(0, hash)).trim();
    if (line === '') continue;
    try {
      entries.push(...parseHostEntries(FILE_LABEL, FILE_UNIT, line));
    } catch (error) {
      if (error instanceof StartupRefusal) return { ok: false, line: index + 1 };
      throw error;
    }
  }
  return { ok: true, entries };
}

export interface ActSiteSourceOptions {
  /** The floor: `BROKER_ATTACHED_ACT_SITES`, read once at startup. */
  readonly env: readonly string[];
  /** `BROKER_ATTACHED_ACT_SITES_FILE`. Absent, the list is exactly {@link env}. */
  readonly file?: string;
  /** Where the one-line notices go. Never given the file's contents or path. */
  readonly log?: (line: string) => void;
  /**
   * How the file is read — injected so a test can count the reads that a
   * `stat` alone should have saved. Absent, the file is read from disk.
   */
  readonly readFile?: (file: string) => string;
}

/** What one `stat` said — the three facts whose change means "read it again". */
interface Signature {
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
}

/**
 * The source for one configuration. See {@link ActSiteSource}.
 *
 * With no `file` the source returns the floor array itself, call after call,
 * so a configuration that never names a file behaves exactly as one that has
 * no such option.
 */
export function createActSiteSource(options: ActSiteSourceOptions): ActSiteSource {
  const { env, file } = options;
  if (file === undefined) return () => env;

  const read = options.readFile ?? ((target: string) => fs.readFileSync(target, 'utf8'));
  const log = options.log ?? (() => undefined);

  /** The merged list for the file as last seen, with the signature it came from. */
  let seen: { readonly signature: Signature | undefined; readonly merged: readonly string[] } = {
    signature: undefined,
    merged: env,
  };
  /** The last notice, so one state of the file is reported once. */
  let noticed = '';

  const notice = (key: string, line: string): void => {
    if (key === noticed) return;
    noticed = key;
    log(line);
  };

  const settle = (signature: Signature | undefined, entries: readonly string[]): void => {
    const known = new Set(env.map((entry) => entry.toLowerCase()));
    const merged = [...env];
    for (const entry of entries) {
      if (known.has(entry.toLowerCase())) continue;
      known.add(entry.toLowerCase());
      merged.push(entry);
    }
    seen = { signature, merged: entries.length === 0 ? env : merged };
  };

  return () => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      // Not there (yet, or any more): the floor alone. A file that comes back
      // has a signature of its own and is read then.
      if (seen.signature !== undefined) settle(undefined, []);
      notice(
        'missing',
        'the act-sites file cannot be read; only BROKER_ATTACHED_ACT_SITES applies',
      );
      return seen.merged;
    }
    const signature: Signature = {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
    };
    const current = seen.signature;
    if (
      current !== undefined &&
      current.mtimeMs === signature.mtimeMs &&
      current.ctimeMs === signature.ctimeMs &&
      current.size === signature.size
    ) {
      return seen.merged;
    }

    if (!stat.isFile() || stat.size > ACT_SITES_FILE_MAX_BYTES) {
      settle(signature, []);
      notice(
        `unusable:${String(signature.mtimeMs)}:${String(signature.size)}`,
        `the act-sites file is not a regular file under ${String(ACT_SITES_FILE_MAX_BYTES)} bytes; only BROKER_ATTACHED_ACT_SITES applies`,
      );
      return seen.merged;
    }

    let text: string;
    try {
      text = read(file);
    } catch {
      settle(undefined, []);
      notice(
        'missing',
        'the act-sites file cannot be read; only BROKER_ATTACHED_ACT_SITES applies',
      );
      return seen.merged;
    }
    const parsed = parseActSiteFile(text);
    if (!parsed.ok) {
      settle(signature, []);
      notice(
        `bad:${String(signature.mtimeMs)}:${String(signature.size)}:${String(parsed.line)}`,
        `the act-sites file has an entry on line ${String(parsed.line)} that is not a host pattern, so none of the file applies; only BROKER_ATTACHED_ACT_SITES applies`,
      );
      return seen.merged;
    }
    settle(signature, parsed.entries);
    // A file that is whole again clears the notice, so a later break is
    // reported afresh rather than looking like the one already said.
    noticed = '';
    return seen.merged;
  };
}

/** Both lists, as they stand at this decision. */
function withExtra(first: ActSiteSource, extra: ActSiteSource): ActSiteSource {
  return () => {
    const base = first();
    const more = extra();
    if (more.length === 0) return base;
    const known = new Set(base.map((entry) => entry.toLowerCase()));
    return [...base, ...more.filter((entry) => !known.has(entry.toLowerCase()))];
  };
}

/**
 * One source per environment, shared by every door that asks.
 *
 * The doors are built in different places (the service operations, the
 * browser-session provider) and must agree about the list they are asked
 * about, so they take it from here rather than each building their own.
 * Sources are kept by the list they were built from, and each environment has
 * one function that follows whichever list it holds now.
 */
const sources = new WeakMap<readonly string[], ActSiteSource>();
const followers = new WeakMap<Environment, ActSiteSource>();
const callerFloor = new AsyncLocalStorage<readonly string[]>();

/**
 * Run `work` on behalf of a caller whose own `BROKER_ATTACHED_ACT_SITES` is
 * `actSites`. A process serving several callers holds one environment, and each
 * of them may act only on what it was started with.
 */
export function runForCaller<T>(actSites: readonly string[], work: () => T): T {
  return callerFloor.run(actSites, work);
}

export function actSiteSourceOf(
  environment: Environment,
  log?: (line: string) => void,
): ActSiteSource {
  // The list is chosen at each call, so a session holding this function answers
  // for whoever is calling it.
  const current = (): ActSiteSource => {
    const floor = callerFloor.getStore() ?? environment.attachedActSites;
    const existing = sources.get(floor);
    if (existing !== undefined) return existing;
    const write = log ?? ((line: string) => process.stderr.write(`${line}\n`));
    const first = createActSiteSource({
      env: floor,
      ...(environment.attachedActSitesFile === undefined
        ? {}
        : { file: environment.attachedActSitesFile }),
      log: write,
    });
    const extraFile = environment.attachedActSitesExtraFile;
    const created =
      extraFile === undefined
        ? first
        : withExtra(
            first,
            createActSiteSource({
              env: [],
              file: extraFile,
              log: (line) => write(`BROKER_ATTACHED_ACT_SITES_EXTRA_FILE: ${line}`),
            }),
          );
    sources.set(floor, created);
    return created;
  };
  current();
  const follower = followers.get(environment) ?? (() => current()());
  followers.set(environment, follower);
  return follower;
}
