import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ACT_SITES_FILE_MAX_BYTES,
  actSiteSourceOf,
  createActSiteSource,
  parseActSiteFile,
  resolveActSites,
} from '../../src/config/act-sites.ts';
import { readEnvironment } from '../../src/config/environment.ts';

/**
 * The act-site list is asked at each decision. These rows drive a **real
 * file** in a temporary directory, edited between calls, because the claim is
 * about what the filesystem says at the moment of the question — and a bad
 * file's contribution is nothing at all, never a partial list, which is the
 * direction a typo must not be able to widen the fence in.
 *
 * What a green run here means: the file's parse and the source's reload rules
 * hold for the shapes below. It does not say the gate reads the source at each
 * door — `gate.test.ts`, `attached.test.ts` and `attached-refusals.test.ts`
 * own that — and a shape of bad file not listed here is not covered.
 */

function scratch(): { file: string; write: (text: string, ageSeconds?: number) => void } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'act-sites-'));
  const file = path.join(directory, 'sites.txt');
  let version = 0;
  return {
    file,
    write: (text) => {
      fs.writeFileSync(file, text, 'utf8');
      // Every write lands on a modification time of its own, so a test never
      // depends on the filesystem's timestamp granularity.
      version += 1;
      const stamp = new Date(Date.UTC(2030, 0, 1, 0, 0, version));
      fs.utimesSync(file, stamp, stamp);
    },
  };
}

// ── The parse, as a table ──────────────────────────────────────────────────

const PARSE_ROWS: readonly {
  readonly name: string;
  readonly text: string;
  readonly expect: readonly string[] | { readonly badLine: number };
}[] = [
  {
    name: 'one entry per line',
    text: 'example.com\nexample.org\n',
    expect: ['example.com', 'example.org'],
  },
  {
    name: 'commas on one line',
    text: 'example.com, example.org',
    expect: ['example.com', 'example.org'],
  },
  { name: 'a wildcard entry', text: '*.example.com', expect: ['*.example.com'] },
  {
    name: 'full-line and trailing comments and blank lines are ignored',
    text: '# the hosts\n\nexample.com # the main one\n   \n# end',
    expect: ['example.com'],
  },
  {
    name: 'windows line endings',
    text: 'example.com\r\nexample.org\r\n',
    expect: ['example.com', 'example.org'],
  },
  { name: 'an empty file is an empty list, not a bad one', text: '', expect: [] },
  { name: 'only comments is an empty list', text: '# nothing yet\n', expect: [] },
  { name: 'a port is not a host', text: 'example.com\nexample.org:8080', expect: { badLine: 2 } },
  { name: 'a scheme is not a host', text: 'https://example.com', expect: { badLine: 1 } },
  { name: 'a path is not a host', text: '\n\nexample.com/shop', expect: { badLine: 3 } },
  { name: 'a trailing comma is an empty entry', text: 'example.com,\n', expect: { badLine: 1 } },
  { name: 'a wildcard inside a label is not a host', text: 'ex*mple.com', expect: { badLine: 1 } },
  {
    name: 'the first bad line is the one named, and the good lines above it are dropped with it',
    text: 'example.com\nexample.org\nbad host\nalso bad host',
    expect: { badLine: 3 },
  },
];

for (const row of PARSE_ROWS) {
  test(`parseActSiteFile: ${row.name}`, () => {
    const parsed = parseActSiteFile(row.text);
    if (Array.isArray(row.expect)) {
      assert.deepEqual(parsed, { ok: true, entries: row.expect });
    } else {
      assert.deepEqual(parsed, { ok: false, line: (row.expect as { badLine: number }).badLine });
    }
  });
}

// ── The source ─────────────────────────────────────────────────────────────

test('with no file the source is the floor itself, call after call', () => {
  const floor = ['example.com'];
  const source = createActSiteSource({ env: floor });
  assert.equal(source(), floor);
  assert.equal(source(), floor);
});

test('an edit between two calls reaches the second: adding a host, then removing it', () => {
  const sites = scratch();
  sites.write('example.org\n');
  const source = createActSiteSource({ env: [], file: sites.file });
  assert.deepEqual(source(), ['example.org']);

  sites.write('example.org\nexample.net\n');
  assert.deepEqual(source(), ['example.org', 'example.net'], 'an added host takes effect');

  sites.write('example.net\n');
  assert.deepEqual(source(), ['example.net'], 'a removed host is refused on the next call');

  sites.write('# nothing listed now\n');
  assert.deepEqual(source(), [], 'an emptied file is acting off');
});

test('the file adds to the floor and never lowers it, and a repeated host is listed once', () => {
  const sites = scratch();
  sites.write('example.org\nEXAMPLE.com\n');
  const source = createActSiteSource({ env: ['example.com'], file: sites.file });
  assert.deepEqual(source(), ['example.com', 'example.org']);
});

test('a file with one bad line contributes nothing, the floor still applies, and the line is logged once', () => {
  const sites = scratch();
  sites.write('example.org\nodd_entry.example.com:8080\nexample.net\n');
  const logged: string[] = [];
  const source = createActSiteSource({
    env: ['example.com'],
    file: sites.file,
    log: (line) => logged.push(line),
  });
  for (let call = 0; call < 5; call += 1) {
    assert.deepEqual(source(), ['example.com'], 'the good lines of a broken file are not taken');
  }
  assert.equal(logged.length, 1, 'one line per state of the file, not one per decision');
  assert.match(logged[0] ?? '', /line 2/);
  assert.ok(!(logged[0] ?? '').includes('odd_entry'), 'the content of the line is not echoed');
  assert.ok(!(logged[0] ?? '').includes(sites.file), 'the path is not echoed');

  // Fixed, the file applies again; broken again, it is reported afresh.
  sites.write('example.org\n');
  assert.deepEqual(source(), ['example.com', 'example.org']);
  sites.write('example.org\nstill not a host\n');
  assert.deepEqual(source(), ['example.com']);
  assert.equal(logged.length, 2);
});

test('a bad file with an empty floor is acting off, never everything', () => {
  const sites = scratch();
  sites.write('*\n');
  assert.deepEqual(createActSiteSource({ env: [], file: sites.file })(), []);
});

test('a missing file is the floor, is logged once, and is picked up when it appears', () => {
  const sites = scratch();
  const logged: string[] = [];
  const source = createActSiteSource({
    env: ['example.com'],
    file: sites.file,
    log: (line) => logged.push(line),
  });
  assert.deepEqual(source(), ['example.com']);
  assert.deepEqual(source(), ['example.com']);
  assert.equal(logged.length, 1);

  sites.write('example.org\n');
  assert.deepEqual(source(), ['example.com', 'example.org']);

  fs.rmSync(sites.file);
  assert.deepEqual(source(), ['example.com'], 'a deleted file leaves the floor, not the last list');
  assert.equal(logged.length, 2, 'the disappearance is reported afresh');
});

test('a directory, or a file past the size ceiling, is not a list', () => {
  const sites = scratch();
  fs.mkdirSync(sites.file);
  assert.deepEqual(createActSiteSource({ env: ['example.com'], file: sites.file })(), [
    'example.com',
  ]);
  fs.rmdirSync(sites.file);

  sites.write(`example.org\n${'# padding\n'.repeat(Math.ceil(ACT_SITES_FILE_MAX_BYTES / 9))}`);
  assert.ok(fs.statSync(sites.file).size > ACT_SITES_FILE_MAX_BYTES);
  assert.deepEqual(createActSiteSource({ env: ['example.com'], file: sites.file })(), [
    'example.com',
  ]);
});

test('an unchanged file is not read again: the stat decides', () => {
  const sites = scratch();
  sites.write('example.org\n');
  let reads = 0;
  const source = createActSiteSource({
    env: [],
    file: sites.file,
    readFile: (target) => {
      reads += 1;
      return fs.readFileSync(target, 'utf8');
    },
  });
  for (let call = 0; call < 10; call += 1) source();
  assert.equal(reads, 1, 'ten decisions on one state of the file read it once');

  sites.write('example.org\nexample.net\n');
  source();
  source();
  assert.equal(reads, 2, 'a changed file is read once more, then cached');
});

test('a read that fails after the stat is the floor, and the next call tries again', () => {
  const sites = scratch();
  sites.write('example.org\n');
  let fail = true;
  const source = createActSiteSource({
    env: ['example.com'],
    file: sites.file,
    readFile: (target) => {
      if (fail) throw new Error('locked');
      return fs.readFileSync(target, 'utf8');
    },
  });
  assert.deepEqual(source(), ['example.com']);
  fail = false;
  assert.deepEqual(source(), ['example.com', 'example.org']);
});

test('resolveActSites: a source is asked each time, an array is itself, and nothing is empty', () => {
  let answer: readonly string[] = ['example.com'];
  const input = (): readonly string[] => answer;
  assert.deepEqual(resolveActSites(input), ['example.com']);
  answer = ['example.org'];
  assert.deepEqual(resolveActSites(input), ['example.org']);
  assert.deepEqual(resolveActSites(['example.net']), ['example.net']);
  assert.deepEqual(resolveActSites(undefined), []);
});

test('actSiteSourceOf is one source per environment, built from its floor and its file', () => {
  const sites = scratch();
  sites.write('example.org\n');
  const environment = readEnvironment({
    env: {
      BROKER_ATTACHED_ACT_SITES: 'example.com',
      BROKER_ATTACHED_ACT_SITES_FILE: sites.file,
    },
    homedir: () => os.tmpdir(),
    platform: 'linux',
  });
  const source = actSiteSourceOf(environment);
  assert.equal(actSiteSourceOf(environment), source, 'every door is asked about the same list');
  assert.deepEqual(source(), ['example.com', 'example.org']);
  sites.write('example.net\n');
  assert.deepEqual(source(), ['example.com', 'example.net']);

  // The second file is added on its own terms: a bad line in it drops it alone.
  const extra = scratch();
  const both = readEnvironment({
    env: {
      BROKER_ATTACHED_ACT_SITES: 'example.com',
      BROKER_ATTACHED_ACT_SITES_FILE: sites.file,
      BROKER_ATTACHED_ACT_SITES_EXTRA_FILE: extra.file,
    },
    homedir: () => os.tmpdir(),
    platform: 'linux',
  });
  const added = actSiteSourceOf(both, () => undefined);
  assert.deepEqual(added(), ['example.com', 'example.net'], 'no file yet');
  extra.write('example.org\nEXAMPLE.com\n');
  assert.deepEqual(added(), ['example.com', 'example.net', 'example.org']);
  extra.write('read.example.org\nhttps://example.com/\n');
  assert.deepEqual(added(), ['example.com', 'example.net']);

  const bare = readEnvironment({ env: {}, homedir: () => os.tmpdir(), platform: 'linux' });
  assert.deepEqual(actSiteSourceOf(bare)(), []);
});
