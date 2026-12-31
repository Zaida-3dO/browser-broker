import assert from 'node:assert/strict';
import test from 'node:test';

import {
  cliAdapter,
  CLI_OPERATION_WAIVERS,
  EXIT,
  NEVER_PRINTED,
  parseArguments,
  withoutSecrets,
} from '../../src/cli/adapter.ts';
import { OPERATION_COMMANDS, STANDALONE_COMMANDS, parseCommand } from '../../src/cli/commands.ts';
import { isWriteOperation, OPERATION_NAMES } from '../../src/adapter/operations.ts';
import type { BrokerService, OperationRequest } from '../../src/adapter/service-seam.ts';
import { run } from '../../src/cli/index.ts';

/**
 * The command-line adapter: row #29.
 *
 * These test the route's own behaviour — parsing, exit codes, output shape,
 * and the fields it must never print. The parity assertions live in the
 * conformance suite; what is here is everything this route decides on its
 * own, which is precisely the surface that could hold a rule of its own if
 * nobody looked.
 *
 * ── Why this suite injects a service ───────────────────────────────
 *
 * What is under test is the adapter's own decisions — which exit code a
 * refusal produces, what the JSON shape looks like, and which fields are
 * never printed. Those are decisions the adapter makes about a RESULT, so
 * the test has to choose the result: an outcome the real service refuses to
 * produce on demand cannot be arranged through a spawn at all. The service
 * seam is the adapter's declared input, so supplying one is using the
 * boundary rather than reaching past it.
 *
 * The spawn-driven gate owns the complementary claim — that the shipped
 * binaries build a real service and reach it — and nothing here duplicates
 * it. This suite never asserts that the wiring exists; it asserts what the
 * adapter does once a result arrives.
 *
 * injected-test-ok: the adapter's exit codes and redaction must be driven from
 * chosen outcomes a real spawn cannot be made to produce on demand, and the
 * seam supplying them is this route's own declared input.
 */

interface Captured {
  readonly code: number;
  readonly out: string[];
  readonly err: string[];
}

/** Drive the command line in process, through its entry point (§5.2). */
async function drive(
  argv: string[],
  options: { service?: BrokerService; env?: NodeJS.ProcessEnv } = {},
): Promise<Captured> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, {
    ...options,
    streams: { out: (line) => out.push(line), err: (line) => err.push(line) },
  });
  return { code, out, err };
}

/** A service that records what it was asked and answers as told. */
function serviceAnswering(
  answer: (request: OperationRequest) => ReturnType<BrokerService['perform']>,
): { service: BrokerService; requests: OperationRequest[] } {
  const requests: OperationRequest[] = [];
  return {
    requests,
    service: {
      perform: (request) => {
        requests.push(request);
        return answer(request);
      },
    },
  };
}

const accepts: BrokerService = {
  perform: () => Promise.resolve({ outcome: 'accepted', value: { state: 'active' } }),
};

// ── The command table ───────────────────────────────────────────────────

test('every operation has a command or a written waiver — §5.3, with the waiver list pinned by name', () => {
  // Named rather than counted, and asserted in both directions: a count would
  // stay green if a command were renamed, and one direction alone would stay
  // green if a command were invented.
  //
  // **The operations not on this table are exactly the ones this route
  // carries a written waiver for, and the subtraction is spelled as a filter
  // on the waiver list rather than as an allowance for "anything missing".**
  // An operation going missing without a waiver still fails here, and the
  // waiver list itself is pinned by name two assertions below — so widening
  // the gap costs an edit to this test, which is the visible change the
  // waiver mechanism exists to demand.
  //
  // **`sign_in_saved` is a write with no command on purpose:** it takes a
  // sealed login that would land in a shell history, and the tool route offers
  // it.
  //
  // **`doctor` is standalone deliberately:** `broker doctor` exists, in
  // `STANDALONE_COMMANDS` and asserted by name in the test below, and
  // `cli/index.ts` runs it *before* the store is opened for arbitration,
  // opening it read-only for diagnosis instead, so that it still reports on
  // an installation whose store the service cannot open at all.
  // **`profile_sessions` has no command at all**: the question it answers
  // is the agent surface's pre-navigation question (§3.19), and the command
  // line's whole-profile answer stays `broker doctor`'s sign-in row. Both
  // waivers are reasons a reviewer can read, and both are permitted on the
  // merits because neither operation is a write.
  const waived = new Set(CLI_OPERATION_WAIVERS.map((waiver) => waiver.operation));
  const withCommands = OPERATION_NAMES.filter((operation) => !waived.has(operation));
  assert.deepEqual(
    OPERATION_COMMANDS.map((command) => command.operation).sort(),
    [...withCommands].sort(),
  );

  // And the waivers that make those legitimate are present and attributed,
  // so the gap above cannot be widened silently: the conformance runner
  // accepts a waiver of this shape only because the operation is not a
  // write.
  assert.deepEqual(
    CLI_OPERATION_WAIVERS.map((waiver) => waiver.operation),
    ['sign_in_saved', 'doctor', 'profile_sessions'],
    'the CLI route waives an operation other than the three accounted for, or waives nothing',
  );
  for (const operation of ['doctor', 'profile_sessions'] as const) {
    assert.equal(
      isWriteOperation(operation),
      false,
      `${operation} became a write, which makes its CLI waiver impermissible`,
    );
  }
});

test('the two-word command resolves to its verb rather than to an unknown noun', () => {
  // `tab` alone is not a command. A shortest-first match would resolve
  // `tab replace` to an unknown noun and never reach the verb.
  const parsed = parseCommand(['tab', 'replace', '--lease-key', 'k']);
  assert.equal(parsed.kind, 'operation');
  assert.equal(parsed.kind === 'operation' ? parsed.command.operation : undefined, 'tab_replace');
  assert.deepEqual(parsed.kind === 'operation' ? parsed.rest : [], ['--lease-key', 'k']);
});

test('the commands with no operation behind them are named, not counted', () => {
  // §5.5's four, plus two reads that decide nothing: `diffs`, which lists the
  // recorded comparisons, and `image`, which serves the bytes of one recorded
  // image (§1.9). `image` takes a lease key — an artifact belongs to the lease
  // that took it — but it still drives no browser and takes no tab budget,
  // which is what puts it here rather than among the ten.
  //
  // `events` is here for the same reason `diffs` is: it reads the decision
  // ledger back, takes no lease and no tab budget, drives no browser and
  // decides nothing. It is in the table because that table is what
  // `broker --help` prints, and a working command absent from it is one a
  // caller has no way to discover.
  //
  // `captures` is the third of those reads (#37): it adds up what the
  // `captures` and `comparisons` tables already record — what pictures cost
  // and what diffs did — and §5.4 puts "list captures" on this surface
  // alongside the other two.
  //
  // `reconcile` is here on a different footing from the reads, and the
  // difference is worth stating because it is the one that could be argued
  // the other way: it **writes**, and it drives a browser. What keeps it off
  // the operation table is not that it is harmless but that it must never be
  // reachable by a caller — it closes pages across a whole browser, which
  // §3.13 puts on the administrative surface and `browser_scoped.never`
  // (§7.3) makes a build rule. §4.3 already holds three operations of exactly
  // that shape, and §5.4 puts them on this route because a person runs them.
  //
  // **Named rather than counted, deliberately**: adding a command has to be a
  // visible edit in this list, and a length assertion would go green on a
  // command nobody meant to ship.
  assert.deepEqual(STANDALONE_COMMANDS.map((command) => command.words.join(' ')).sort(), [
    'captures',
    'diffs',
    'doctor',
    'events',
    'image',
    'init',
    'login',
    'reconcile',
    'snapshot',
  ]);
});

test('a command this build does not have is refused rather than guessed at', async () => {
  const result = await drive(['teleport']);
  assert.equal(result.code, EXIT.malformed);
  assert.match(result.err.join('\n'), /Unrecognised command/u);
});

// ── Argument parsing ────────────────────────────────────────────────────

test('both flag spellings parse, and a bare flag is a boolean', () => {
  assert.deepEqual(parseArguments(['--session-id', 'session-a', '--full-page']), {
    session_id: 'session-a',
    full_page: true,
  });
  assert.deepEqual(parseArguments(['--session-id=session-a']), { session_id: 'session-a' });
});

test('a flag followed by another flag is a boolean, not a value', () => {
  // The boundary that decides whether `--wait --json` means "wait for json".
  assert.deepEqual(parseArguments(['--wait', '--json']), { wait: true, json: true });
});

test('the terminal spells keys with hyphens and the service receives underscores', async () => {
  const recorder = serviceAnswering(() =>
    Promise.resolve({ outcome: 'accepted' as const, value: {} }),
  );
  await drive(['claim', '--session-id', 'session-a', '--browser', 'regular'], {
    service: recorder.service,
  });

  assert.equal(recorder.requests.length, 1);
  assert.deepEqual(recorder.requests[0]?.arguments, {
    session_id: 'session-a',
    browser: 'regular',
  });
});

// ── One operation, one service call ─────────────────────────────────────

test('a command makes exactly ONE service call, and names the route it came in on', async () => {
  // An adapter that composed two calls and reported the pair as one operation
  // is how a route grows rules of its own (`CLAUDE.md`, §8).
  const recorder = serviceAnswering(() =>
    Promise.resolve({ outcome: 'accepted' as const, value: {} }),
  );
  await drive(['navigate', '--lease-key', 'k', '--url', 'https://example.com/'], {
    service: recorder.service,
  });

  assert.equal(recorder.requests.length, 1, 'the route did not make exactly one call');
  assert.equal(recorder.requests[0]?.operation, 'navigate');
  assert.equal(recorder.requests[0]?.adapter, 'cli');
});

test('the adapter refuses input that is not an argument vector', async () => {
  // A shell only ever produces an array of strings. Anything else is a caller
  // reaching past the transport, so it is refused rather than coerced.
  await assert.rejects(
    () => cliAdapter.invoke(accepts, 'status', { lease_key: 'k' }),
    /argument vector/u,
  );
});

// ── Exit codes (§5.6) ───────────────────────────────────────────────────

test('an accepted operation exits zero', async () => {
  const result = await drive(['status', '--lease-key', 'k'], { service: accepts });
  assert.equal(result.code, EXIT.accepted);
});

test('QUEUED is accepted, not a failure — the distinction §5.6 makes explicitly', async () => {
  // "Exit codes are chosen so situations wanting opposite responses are
  // distinguishable without parsing anything: accepted (**including
  // queued**)". A caller that treated a queue place as an error would abandon
  // exactly the wait the queue exists to make orderly.
  const queued: BrokerService = {
    perform: () =>
      Promise.resolve({ outcome: 'accepted', value: { state: 'queued', position: 3 } }),
  };
  const result = await drive(['claim', '--browser', 'regular'], { service: queued });

  assert.equal(result.code, EXIT.accepted);
  assert.match(result.out.join('\n'), /queued/u);
});

test('a refusal exits with its OWN code, distinct from a malformed command', async () => {
  // The distinction is the point: "a refusal is the service working". A
  // caller can retry a refusal intelligently; it cannot retry a typo.
  const refuses: BrokerService = {
    perform: () =>
      Promise.resolve({
        outcome: 'refused',
        code: 'unknown_browser',
        rule: 'claim.browser_known',
        message: 'There are two browsers.',
      }),
  };

  const refused = await drive(['claim', '--browser', 'third'], { service: refuses });
  const malformed = await drive(['teleport']);

  assert.equal(refused.code, EXIT.refused);
  assert.equal(malformed.code, EXIT.malformed);
  assert.notEqual(refused.code, malformed.code, 'a refusal is indistinguishable from a typo');
  assert.notEqual(refused.code, EXIT.accepted);
});

test('a refusal names the rule on the error stream', async () => {
  const refuses: BrokerService = {
    perform: () =>
      Promise.resolve({
        outcome: 'refused',
        code: 'invalid_address',
        rule: 'navigate.scheme_allowed',
        message: 'A local-file address is refused.',
      }),
  };
  const result = await drive(['navigate', '--lease-key', 'k', '--url', 'file:///etc/passwd'], {
    service: refuses,
  });

  assert.match(result.err.join('\n'), /navigate\.scheme_allowed/u);
});

// ── Output (§5.6) ───────────────────────────────────────────────────────

test('the machine-readable mode puts ALL human text on the error stream', async () => {
  // "a caller that did not ask for prose gets none" — so the document on the
  // output stream must parse, with nothing else beside it.
  const refuses: BrokerService = {
    perform: () =>
      Promise.resolve({
        outcome: 'refused',
        code: 'key_missing',
        rule: 'key.present',
        message: 'This operation needs the lease key.',
      }),
  };
  const result = await drive(['status', '--json'], { service: refuses });

  const document: unknown = JSON.parse(result.out.join('\n'));
  assert.deepEqual(document, { outcome: 'refused', code: 'key_missing', rule: 'key.present' });
  assert.match(result.err.join('\n'), /needs the lease key/u);
  assert.equal(
    result.out.join('\n').includes('needs the lease key'),
    false,
    'prose leaked into the machine-readable document',
  );
});

test('the machine-readable mode produces ONE document per call', async () => {
  const result = await drive(['status', '--lease-key', 'k', '--json'], { service: accepts });
  const lines = result.out.filter((line) => line.trim() !== '');
  assert.equal(lines.length, 1, 'a call produced more than one document');
});

// ── The lease key is never printed (§5.6) ───────────────────────────────

test('the lease key is NEVER printed - absent rather than masked', async () => {
  // 5.6: "The lease key is never printed by any command, including in error
  // output and in the machine-readable mode, where the field is absent rather
  // than masked."
  //
  // Driven through `status` rather than `claim`. The grant is 5.6's one named
  // exception and is asserted separately below; every other command, which is
  // to say this rule's whole domain, is asserted here.
  const leaks: BrokerService = {
    perform: () =>
      Promise.resolve({
        outcome: 'accepted',
        value: { state: 'active', lease_key: 'the-secret-key', browser: 'regular' },
      }),
  };

  const json = await drive(['status', '--lease-key', 'k', '--json'], { service: leaks });
  const human = await drive(['status', '--lease-key', 'k'], { service: leaks });

  for (const stream of [json.out, json.err, human.out, human.err]) {
    assert.equal(
      stream.join('\n').includes('the-secret-key'),
      false,
      'the lease key reached a stream',
    );
  }

  // Absent, not masked: no placeholder either.
  const document = JSON.parse(json.out.join('\n')) as { value: Record<string, unknown> };
  assert.equal('lease_key' in document.value, false, 'the field was masked rather than removed');
  assert.equal(document.value['state'], 'active', 'the rest of the result was lost');
});

test('the grant is the ONE command that returns the key, and only on the grant', async () => {
  // 5.6's named exception. Asserted as a pair with the test above, because
  // either half alone is satisfiable by the wrong thing: strip everywhere and
  // `claim` mints leases nobody can address; strip nowhere and the rule is
  // gone. Both are what the surface must do, so both are pinned.
  const grants: BrokerService = {
    perform: () =>
      Promise.resolve({
        outcome: 'accepted',
        value: { outcome: 'granted', claimId: 'a-claim', key: 'the-secret-key' },
      }),
  };

  const granted = await drive(['claim', '--browser', 'regular', '--json'], { service: grants });
  const document = JSON.parse(granted.out.join('\n')) as { value: Record<string, unknown> };
  assert.equal(
    document.value['key'],
    'the-secret-key',
    'the grant withheld the key, so the lease it just took capacity for is unreachable',
  );

  // The edge of the hole: the same shape from any other command is stripped.
  // A surface that opened the exception by result shape rather than by
  // operation would leak here.
  const status = await drive(['status', '--lease-key', 'k', '--json'], { service: grants });
  const other = JSON.parse(status.out.join('\n')) as { value: Record<string, unknown> };
  assert.equal('key' in other.value, false, 'a command that is not the grant returned a key');

  // And the exception does not extend to a refusal of the grant itself.
  const refusesGrant: BrokerService = {
    perform: () =>
      Promise.resolve({
        outcome: 'refused',
        code: 'unknown_browser',
        rule: 'claim.browser_known',
        message: 'There is no browser by that name.',
        details: { key: 'the-secret-key' },
      }),
  };
  const refused = await drive(['claim', '--browser', 'nope', '--json'], { service: refusesGrant });
  for (const stream of [refused.out, refused.err]) {
    assert.equal(
      stream.join('\n').includes('the-secret-key'),
      false,
      'a refused grant leaked a key',
    );
  }
});

test('the lease key is stripped at every depth, and from refusal details too', () => {
  const stripped = withoutSecrets({
    outer: { leaseKey: 'a', list: [{ key: 'b' }, { safe: 'c' }] },
    safe: 'd',
  }) as Record<string, Record<string, unknown>>;

  assert.equal(JSON.stringify(stripped).includes('"a"'), false);
  assert.equal(JSON.stringify(stripped).includes('"b"'), false);
  assert.equal(stripped['safe'], 'd');
  assert.deepEqual((stripped['outer']?.['list'] as unknown[])[1], { safe: 'c' });
});

test('every spelling of the key is on the never-printed list, by name', () => {
  // Named entries rather than a count, for the reason `MILESTONES.md` gives
  // about a hollow test that iterated a list instead of naming it.
  assert.deepEqual([...NEVER_PRINTED].sort(), ['key', 'leaseKey', 'lease_key']);
});

// ── The unbuilt commands say so honestly ────────────────────────────────

test('a command with no operation behind it refuses rather than pretending', async () => {
  // **This assertion outlived the state it was written for, and was rewritten
  // rather than deleted.** It used to require `login` to report itself "not
  // built yet". All four of SCHEMA.md 5.5's commands are now built, so there
  // is no unbuilt one left to point it at — and pointing it at a working
  // command would have made it pass while asserting nothing.
  //
  // The property worth keeping is the one that generalises: a command driven
  // on this route **without a service** must refuse and say so, never report
  // success. For `login` that is the strongest form of the claim, because the
  // thing it would otherwise do is open a browser window for a person.
  const result = await drive(['login']);
  assert.notEqual(result.code, EXIT.accepted, 'a command with no service reported success');
  assert.match(result.err.join('\n'), /service\.not_built/u);
});

test('an operation command with no service says so rather than reporting success', async () => {
  // The failure this guards against is the one `DECISIONS.md` §5 is about, in
  // the other direction: a route reporting an operation that did not happen.
  const result = await drive(['claim', '--browser', 'regular']);
  assert.equal(result.code, EXIT.refused);
  assert.match(result.err.join('\n'), /service\.not_built/u);
});

// ── Usage ───────────────────────────────────────────────────────────────

test('usage lists every command, so the table and the help cannot drift', async () => {
  const result = await drive(['--help']);
  const text = result.out.join('\n');
  for (const command of [...OPERATION_COMMANDS, ...STANDALONE_COMMANDS]) {
    assert.match(text, new RegExp(`broker ${command.words.join(' ')}`, 'u'));
  }
});

// ── A value that begins with dashes ─────────────────────────────────────

/**
 * The intermittent conformance failure of `MILESTONES.md` #72, as a test that
 * runs every time instead of about once in six thousand.
 *
 * A lease key is 32 random bytes as base64url, and that alphabet contains
 * `-`, so roughly **one key in 6,250 begins with `--`**. The parser used to
 * decide "the next word starts with `--`, so this option is a boolean", which
 * swallowed such a key: `lease_key` arrived as `true` and the service refused
 * the call for a missing key, against a caller holding a perfectly good one.
 *
 * That is why the conformance suite failed intermittently on the `cli` route
 * and on **no particular case** — the seed mints a fresh key per case-and-route
 * pair, so which case is hit is whichever pair happened to draw the key. It
 * survived every attempt to reproduce it by repeating one case, because
 * repetition of a single case does not draw more keys than the suite does.
 *
 * The key below is a real `mintKey()` output, kept verbatim rather than
 * generated: a generated one would reproduce this about once in six thousand
 * runs, which is the flake rather than a test for it.
 */
const KEY_BEGINNING_WITH_DASHES = '--SgvBJ5qVwX2T8B9XEhfQHsD2iZ2maYPC0sflBlFjg';

test('a value that begins with -- is a value, not the next option', () => {
  const parsed = parseArguments(['--lease-key', KEY_BEGINNING_WITH_DASHES, '--json']);

  // The key reaches the service intact. Asserted by value rather than by
  // "is not true", so a parser that mangled it in some other way also fails.
  assert.equal(parsed['lease_key'], KEY_BEGINNING_WITH_DASHES);
  // And the option after it is still read as an option.
  assert.equal(parsed['json'], true);
});

test('an option genuinely followed by another option is still a boolean', () => {
  // The other half, and the reason this cannot be fixed by simply never
  // treating a `--` word as an option: two real flags in a row must not make
  // the first one consume the second as its value.
  const parsed = parseArguments(['--wait', '--json']);

  assert.equal(parsed['wait'], true);
  assert.equal(parsed['json'], true);
});

test('the equals form carries a value beginning with dashes too', () => {
  const parsed = parseArguments([`--lease-key=${KEY_BEGINNING_WITH_DASHES}`]);

  assert.equal(parsed['lease_key'], KEY_BEGINNING_WITH_DASHES);
});
