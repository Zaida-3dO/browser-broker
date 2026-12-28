import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { run, serviceUnavailable } from '../../src/cli/index.ts';
import { OPERATION_COMMANDS, STANDALONE_COMMANDS } from '../../src/cli/commands.ts';
import { openStoreForDiagnosis } from '../../src/store/open.ts';
import { readStoreVersion, stepSchema } from '../../src/store/schema/step.ts';
import { EXPECTED_VERSION } from '../../src/store/schema/steps.ts';
import { encodeMessage, METHODS, PROTOCOL_VERSION } from '../../src/tool/protocol.ts';
import { makeTempStore, type TempStore } from '../helpers/temp-store.ts';
import { sharePath } from '../helpers/paths.ts';

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const entryPoint = path.join(repositoryRoot, 'src', 'bin', 'broker.ts');
const toolEntryPoint = path.join(repositoryRoot, 'src', 'bin', 'broker-tool.ts');

interface Captured {
  readonly code: number;
  readonly out: string[];
  readonly err: string[];
}

/** Drive the command line in process, with an argument vector. */
async function drive(argv: string[], env: NodeJS.ProcessEnv): Promise<Captured> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, {
    env,
    streams: { out: (l) => out.push(l), err: (l) => err.push(l) },
  });
  return { code, out, err };
}

interface Spawned {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

/**
 * Spawn the tool shim against an **existing** store, write the given lines,
 * close the pipe, collect the result.
 *
 * The store is supplied rather than created, because the state under test is
 * a store this build cannot read — one the shim must meet as it is, not step
 * first. The three environment keys are the ones every spawned case here
 * sets, so a run on a machine with a store of its own cannot reach it.
 */
async function spawnToolSession(store: TempStore, lines: readonly string[]): Promise<Spawned> {
  return await new Promise<Spawned>((resolve, reject) => {
    const child = spawn(process.execPath, [toolEntryPoint], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        BROKER_DB: store.environment.databasePath,
        BROKER_ARTIFACTS_ROOT: store.environment.artifactsRoot,
        BROKER_PROFILE_ROOT: store.environment.profileRoot,
      },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));

    for (const line of lines) {
      child.stdin.write(`${line}\n`);
    }
    // Closing the pipe is the caller going away. The session must end.
    child.stdin.end();
  });
}

test('the bare invocation opens the store, steps the schema and exits zero', async () => {
  const temp = makeTempStore();
  try {
    const result = await drive([], { BROKER_DB: temp.environment.databasePath });
    assert.equal(result.code, 0);
    assert.ok(fs.existsSync(temp.environment.databasePath));
    assert.ok(result.out.some((line) => line.startsWith('schema:')));
  } finally {
    temp.remove();
  }
});

test('running twice is idempotent — every spawn runs the handshake', async () => {
  const temp = makeTempStore();
  try {
    const first = await drive([], { BROKER_DB: temp.environment.databasePath });
    const second = await drive([], { BROKER_DB: temp.environment.databasePath });
    assert.equal(first.code, 0);
    assert.equal(second.code, 0);
  } finally {
    temp.remove();
  }
});

test('the version flag prints a version and exits zero', async () => {
  const result = await drive(['--version'], {});
  assert.equal(result.code, 0);
  assert.match(result.out.join('\n'), /\d+\.\d+\.\d+/);
});

test('the help flag prints usage and exits zero', async () => {
  const result = await drive(['--help'], {});
  assert.equal(result.code, 0);
  assert.match(result.out.join('\n'), /Usage:/);
});

/* ───────────── a caller cannot use what it cannot discover ───────────── */

test('every command the dispatcher accepts is listed in the top-level help', async () => {
  // ── Why the candidates come from OUTSIDE the command table ────────────
  //
  // The obvious spelling of this test — walk the command table, require each
  // entry in the help — **cannot fail for the defect it is named after.** The
  // help is rendered *from* that table, so a command missing from the table is
  // missing from both sides and the loop simply does not check it. Measured:
  // deleting the `events` entry left this suite green.
  //
  // So the candidate words are listed here deliberately, as a second opinion
  // about what this build accepts, and each is put to the dispatcher: a word
  // it does not know is answered `Unrecognised command`. Anything it *does*
  // accept must appear in the help. The duplication is the mechanism, not an
  // oversight — a rule derived entirely from the thing under test is not a
  // rule.
  //
  // The gap this catches: `events` was implemented, reachable and working, and
  // absent from the table, so it appeared in no help output at all. Nothing
  // failed; it was undiscoverable.
  const candidates = [
    'claim',
    'status',
    'release',
    'tab replace',
    'navigate',
    'act',
    'read',
    'evaluate',
    'capture',
    'feedback',
    'snapshot',
    'doctor',
    'login',
    'init',
    'diffs',
    'image',
    'events',
  ];

  const top = (await drive(['--help'], {})).out.join('\n');

  for (const name of candidates) {
    const attempt = await drive([...name.split(' '), '--help'], {});
    const answered = attempt.err.join('\n');
    assert.doesNotMatch(
      answered,
      /Unrecognised command/,
      `this test's candidate list disagrees with the dispatcher: it expects \`${name}\` to be a command and the dispatcher does not know it`,
    );

    assert.ok(
      top.includes(`broker ${name}`),
      `\`broker ${name}\` is dispatched but missing from the top-level help, so a caller has no way to find it`,
    );
  }
});

test('a command that documents options prints each of them in its own help', async () => {
  // The options live on the command table so that this can be derived too. A
  // documented option that the renderer drops is the same defect as an
  // undocumented one — `claim --wait` worked and appeared nowhere.
  for (const command of [...OPERATION_COMMANDS, ...STANDALONE_COMMANDS]) {
    const options = command.options ?? [];
    if (options.length === 0) {
      continue;
    }
    const help = (await drive([...command.words, '--help'], {})).out.join('\n');
    for (const option of options) {
      assert.ok(
        help.includes(option.flag),
        `\`broker ${command.words.join(' ')} --help\` does not mention ${option.flag}`,
      );
    }
  }
});

test('claim documents --wait, which changes what the command does', async () => {
  // Named explicitly as well as covered by the rule above, because this one is
  // not a convenience: without it a caller has no way to learn that `claim`
  // can hold its queue place rather than returning it.
  const help = (await drive(['claim', '--help'], {})).out.join('\n');
  assert.match(help, /--wait/);
  assert.match(help, /queued place|queue place/i);
});

test('claim documents the two flags it refuses you for omitting', async () => {
  // Named explicitly rather than left to the rule above for the reason the
  // rule cannot express: these two are *required*. `claim.session_bounded` and
  // `claim.purpose_bounded` refuse without them, so a help text omitting them
  // taught a reader how to call this command unsuccessfully — and the caller
  // who then guessed `--session` was refused a second time in identical words.
  const help = (await drive(['claim', '--help'], {})).out.join('\n');
  assert.match(help, /--session-id/);
  assert.match(help, /--purpose/);
});

test('reconcile documents --session-id, and that omitting it is fine', async () => {
  // The optionality is the point and is why it needs saying out loud: a caller
  // who does not know the flag exists gets the general caution and no way to
  // learn a better answer was available for the asking.
  const help = (await drive(['reconcile', '--help'], {})).out.join('\n');
  assert.match(help, /--session-id/);
  assert.match(help, /Optional/i);
});

test('a mistyped flag is refused, naming it and what the command does accept', async () => {
  const temp = makeTempStore();
  try {
    // The incident this is named after: `--session` for `--session-id`, which
    // was accepted, discarded, and left the command reporting truthfully that
    // nothing had been passed.
    const result = await drive(['reconcile', 'regular', '--session', 'a-session'], {
      BROKER_DB: temp.environment.databasePath,
    });

    assert.equal(result.code, 2);
    const said = result.err.join('\n');
    // The flag that was wrong...
    assert.match(said, /--session\b/);
    // ...and the set it should have come from, the way `claim.browser_known`
    // names the browsers. Naming only the mistake leaves the caller guessing.
    assert.match(said, /--session-id/);
    assert.match(said, /--browser/);
  } finally {
    temp.remove();
  }
});

test('a known flag is still accepted, so the refusal has not swallowed the command', async () => {
  const temp = makeTempStore();
  try {
    // The mirror of the test above, and the one that would catch a refusal
    // written too broadly: `--session-id` is a real flag of `reconcile` and
    // must survive. It gets past parsing to the browser check, which is a
    // different refusal with a different code.
    const result = await drive(['reconcile', 'regular', '--session-id', 'a-session'], {
      BROKER_DB: temp.environment.databasePath,
    });

    assert.notEqual(result.code, 2);
    assert.ok(!result.err.join('\n').includes('There is no option named'), result.err.join('\n'));
  } finally {
    temp.remove();
  }
});

test('an unrecognised option is refused with a non-zero code', async () => {
  const result = await drive(['--nonsense'], {});
  assert.equal(result.code, 2);
  assert.match(result.err.join('\n'), /Unrecognised option/);
});

test('a command noun this build does not define is refused rather than guessed at', async () => {
  // The example was `init` while the command surface was empty. `init` is now
  // one of the four commands with no operation behind them (`SCHEMA.md`
  // §5.5), so it is a *defined* command that reports it is not built — a
  // different answer, and the right one. The assertion this test exists to
  // make is about a noun the build genuinely does not have, so it takes one.
  const result = await drive(['teleport'], {});
  assert.equal(result.code, 2);
  assert.match(result.err.join('\n'), /Unrecognised command/);
});

test('login without a service refuses for its own reason, not as an unknown word', async () => {
  // **This assertion changed shape when `login` was built, and the reason is
  // worth keeping.** It used to assert that `login` reported itself "not
  // built yet" — the honest answer while nothing implemented it. Every
  // standalone command is now implemented, so there is no owed command left
  // to point it at, and re-pointing it at a working one would have made it
  // pass for the wrong reason.
  //
  // What it asserts instead is the property that actually matters and that
  // survived the change: a command driven **without a service** refuses,
  // names why, and is not mistaken for an unknown word. For `login`
  // specifically that refusal is load-bearing rather than incidental —
  // signing in claims the browser through the service so that a person is
  // never handed a window a caller is using, and a route that opened one
  // anyway when it could not claim it would defeat the whole of §5.5.1's
  // first step.
  const result = await drive(['login'], {});
  assert.notEqual(result.code, 0);
  assert.doesNotMatch(result.err.join('\n'), /Unrecognised command/);
  assert.match(result.err.join('\n'), /service\.not_built/);
  // And it says what it would have risked, rather than only that it failed.
  assert.match(result.err.join('\n'), /window/);
});

test('a service that failed to start answers every call with why, the build and the way out', async () => {
  // The way out is keyed on the rule. Only a store newer than the build is
  // about a pinned, older launcher; a step that would have left the store
  // inconsistent is the opposite case, and pointing that reader at a launcher
  // entry sends them the wrong way.
  const cases: readonly {
    rule: string;
    message: string;
    says: readonly RegExp[];
    never: readonly RegExp[];
  }[] = [
    {
      rule: 'startup.schema_stepped',
      message: 'The store is at schema version 14 and this build understands version 11.',
      says: [/version 14/, /version 11/, /\.mcp\.json/, /launch a current build/],
      never: [/rolled back/],
    },
    {
      rule: 'startup.schema_step_intact',
      message:
        'Stepping the schema from version 13 to 14 left 2 row(s) naming something that does not exist. The store has been left at version 13 rather than committed in that state.',
      says: [/version 13 to 14/, /older than this build/, /rolled back/, /earlier build/],
      never: [/\.mcp\.json/, /pinned/, /launch a current build/],
    },
    {
      rule: 'config.value_readable',
      message: 'BROKER_DB is set but empty.',
      says: [/BROKER_DB/, /Fix what the message names/],
      never: [/\.mcp\.json/, /rolled back/],
    },
  ];
  for (const { rule, message, says, never } of cases) {
    const service = serviceUnavailable({ rule, message, version: '0.7.0' });
    const outcome = await service.perform({
      operation: 'claim',
      adapter: 'tool-stdio',
      arguments: {},
    });
    assert.ok(outcome.outcome === 'refused');
    assert.equal(outcome.rule, rule);
    assert.match(outcome.message, /build 0\.7\.0/);
    assert.match(outcome.message, /"claim" was not run/);
    assert.doesNotMatch(outcome.message, /not present/);
    for (const pattern of says) {
      assert.match(outcome.message, pattern, `${rule} should say ${String(pattern)}`);
    }
    for (const pattern of never) {
      assert.doesNotMatch(outcome.message, pattern, `${rule} must not say ${String(pattern)}`);
    }
  }
});

test('a refusal exits non-zero and names the rule on the error stream', async () => {
  const result = await drive([], { BROKER_DB: '' });
  assert.equal(result.code, 1);
  assert.match(result.err.join('\n'), /config\.value_readable/);
  assert.match(result.err.join('\n'), /BROKER_DB/);
});

test('a network store location refuses the spawn', async () => {
  const result = await drive([], { BROKER_DB: sharePath('host', 'share', 'broker.db') });
  assert.equal(result.code, 1);
  assert.match(result.err.join('\n'), /store\.not_on_network_filesystem/);
});

test('the executable entry point spawns, creates the store and exits zero', async () => {
  // A spawned test, and the seed of the clean-checkout install-and-run row:
  // a real process, with only the store location set, proving the wiring
  // rather than the logic.
  const temp = makeTempStore();
  try {
    const { stdout } = await execFileAsync(process.execPath, [entryPoint], {
      env: { ...process.env, BROKER_DB: temp.environment.databasePath },
    });
    assert.ok(fs.existsSync(temp.environment.databasePath));
    assert.match(stdout, /schema:/);
  } finally {
    temp.remove();
  }
});

test('a stale build answers every tool call with the startup rule, the build and the way out', async () => {
  // ── The defect this pins ──────────────────────────────────────────────
  //
  // A build older than the store it was pointed at used to answer every call
  // `service.not_built` — a misleading reason that sent callers looking for
  // a missing feature when the real problem was a launcher pinned to an
  // older build than the store. The refusal now names the startup rule, the
  // build that refused, and the way out, on every call, over the real wire.
  //
  // **Why this is a spawn and not an in-process case:** the wiring under test
  // is what the shim does at startup — the catch that turns the thrown
  // refusal into the service it serves — and that code runs once, at module
  // load, in the process the caller spawns. Nothing that imports the shim can
  // observe it, and a case composed in-process would assert this file's own
  // assembly rather than the shipped one. The message shapes themselves are
  // pinned in process above; what only a spawn can reach is that the shipped
  // shim actually passes them.
  const temp = makeTempStore();
  try {
    // A store a newer build has already stepped: the ordinary stale-copy
    // situation. Derived rather than written as a literal, because the
    // assertion is "a build refuses a store newer than itself", not "a build
    // refuses one particular version".
    const seeded = openStoreForDiagnosis(temp.environment);
    await stepSchema(seeded.db);
    seeded.db.pragma(`user_version = ${EXPECTED_VERSION + 1}`);
    seeded.close();

    const manifest = await import('../../package.json', { with: { type: 'json' } });
    const buildVersion = String(manifest.default.version);

    const result = await spawnToolSession(temp, [
      encodeMessage({
        id: 1,
        method: METHODS.initialize,
        params: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'a-test-client', version: '1.0.0' },
        },
      }),
      encodeMessage({
        id: 2,
        method: METHODS.callTool,
        params: { name: 'browser_doctor', arguments: {} },
      }),
      encodeMessage({
        id: 3,
        method: METHODS.callTool,
        params: {
          name: 'browser_claim',
          arguments: { session_id: 'a-session', purpose: 'a purpose' },
        },
      }),
    ]);

    // The session served and exited cleanly: a failed startup degrades the
    // service, it does not kill the process.
    assert.equal(result.code, 0, `the session did not exit cleanly: ${result.err}`);

    // The refusal reached the error stream too — the half a person running
    // the process by hand reads.
    assert.match(result.err, /refused \(startup\.schema_stepped\)/);
    assert.ok(result.err.includes(`schema version ${String(EXPECTED_VERSION + 1)}`), result.err);

    const lines = result.out.trim().split('\n');
    assert.equal(lines.length, 3, `expected three responses, got: ${result.out}`);
    // The count asserted above is what makes the tuple below safe: three
    // responses, parsed, in the order they were asked for.
    const [initialized, doctor, claim] = lines.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    ) as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
    assert.deepEqual(
      [initialized['id'], doctor['id'], claim['id']],
      [1, 2, 3],
      'responses did not correlate with their requests',
    );

    // The handshake still answered: the caller gets a session it can read
    // rather than a process that vanished.
    const serverInfo = (initialized['result'] as { serverInfo?: { name?: string } } | undefined)
      ?.serverInfo;
    assert.equal(serverInfo?.name, 'browser-broker');

    for (const [response, tool, operation] of [
      [doctor, 'browser_doctor', 'doctor'],
      [claim, 'browser_claim', 'claim'],
    ] as const) {
      // A refusal is a result carrying a refusal, never a protocol error —
      // the distinction a caller retries on.
      assert.equal(response['error'], undefined, `${tool} came back as a protocol error`);
      const payload = response['result'] as {
        isError?: boolean;
        content?: { type: string; text: string }[];
        structuredContent?: { outcome?: string; code?: string; rule?: string; message?: string };
      };
      assert.equal(payload?.isError, true, `${tool} was not flagged as an error`);

      const structured = payload?.structuredContent;
      assert.equal(structured?.outcome, 'refused');
      // The code says the service could not run; the rule says why. The
      // misleading `service.not_built` is the reason the defect shipped.
      assert.equal(structured?.code, 'service_unavailable');
      assert.equal(structured?.rule, 'startup.schema_stepped');

      const message = structured?.message ?? '';
      // The build that refused, the call that was not run, the schema
      // versions the refusal stated, and the way out this rule gets.
      assert.ok(message.includes(`build ${buildVersion}`), message);
      assert.ok(message.includes(`"${operation}" was not run`), message);
      assert.ok(message.includes(`schema version ${String(EXPECTED_VERSION + 1)}`), message);
      assert.ok(message.includes(`version ${String(EXPECTED_VERSION)}`), message);
      assert.match(message, /\.mcp\.json/, message);
      assert.match(message, /launch a current build/, message);
      assert.match(message, /Nothing was changed in the store/, message);
      assert.doesNotMatch(message, /not built|not present/, message);

      // The text half a model reads carries the same answer.
      const text = payload?.content?.[0]?.text ?? '';
      assert.ok(text.includes('startup.schema_stepped'), text);
      assert.ok(text.includes(`"${operation}" was not run`), text);
    }

    // ── The physical side, per the rejection rule ────────────────────────
    //
    // A refusal asserts the response *and* that nothing happened. The store
    // was neither downgraded nor stepped, no claim row and no tab row was
    // written, and no installation work happened around the store: the
    // refused build read the version and touched nothing else.
    const after = openStoreForDiagnosis(temp.environment);
    try {
      assert.equal(readStoreVersion(after.db), EXPECTED_VERSION + 1);
      const rowCount = (table: string): number =>
        (after.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      assert.equal(rowCount('claims'), 0);
      assert.equal(rowCount('tabs'), 0);
    } finally {
      after.close();
    }
    assert.ok(
      !fs.existsSync(temp.environment.artifactsRoot),
      'the refused spawn created an artefacts root',
    );
    assert.ok(
      !fs.existsSync(temp.environment.profileRoot),
      'the refused spawn created a profile root',
    );
  } finally {
    temp.remove();
  }
});

/**
 * The no-browser note is conditional, and both sides of the condition matter.
 *
 * ── Why this test injects a service, when the operations check must not ──
 *
 * `scripts/check-operations.mjs` owns the `pageDriven: false` case and owns
 * it deliberately: it injects nothing, spawns the real binaries and proves
 * that the build a person installs tells the truth. That is the stronger
 * claim and it is not duplicated here.
 *
 * **What it cannot reach reliably is the other branch**, which is why these
 * two tests exist. `src/bin/broker.ts:103` passes `session: runtime.session`,
 * so `pageDriven: true` is reachable through a real spawn, and the
 * justification for injecting here is therefore measured rather than assumed.
 * It holds, for a reason worth writing down.
 *
 * `scripts/check-operations.mjs` asserts this spawn-side, but its assertion
 * is a **biconditional** between the prose and `pageDriven: false`.
 * The contradiction it can detect — `pageDriven: true` printed beside "no
 * browser was reached" — only exists on a run where a browser was actually
 * reached. On a run with none, a note printed unconditionally is
 * indistinguishable from a correct one, and the gate passes.
 *
 * **The faithful mutation these kill**, named as the rule requires: the
 * no-browser note rendered on `pageDriven !== undefined` instead of
 * `pageDriven === false` (`src/cli/index.ts`), which tells a person no page
 * was driven on a call where one was.
 *
 * **Measured, not reasoned:** with that mutation planted, five consecutive
 * local runs of the operations check caught it twice. And continuous
 * integration has no browser at all, so there the gate never observes the
 * branch that would expose it — it would catch this essentially never.
 *
 * These two tests kill it on every run, on every machine, which is why they
 * stay rather than being folded into the gate and deleted.
 *
 * injected-test-ok: the operations gate only observes the no-browser branch on
 * a runner without a browser, so an unconditionally printed note survives it
 * there; these reach the driven branch deterministically at the adapter seam.
 *
 * So this reaches the unreachable state the only way it can be reached, at
 * the adapter's declared seam, and asserts the note is **absent**. It is
 * paired with the negative case below so that a renderer which simply never
 * prints the note fails too — one assertion without the other is satisfied by
 * deleting the feature.
 */
async function driveWithResult(value: Readonly<Record<string, unknown>>): Promise<Captured> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(['capture', '--lease-key', 'a-key', '--tab-id', 'a-tab'], {
    env: {},
    streams: { out: (l) => out.push(l), err: (l) => err.push(l) },
    service: { perform: () => Promise.resolve({ outcome: 'accepted' as const, value }) },
  });
  return { code, out, err };
}

test('a page verb that did drive a browser carries no no-browser note', async () => {
  const result = await driveWithResult({
    claimId: 'a-claim',
    tabId: 'a-tab',
    expiresAt: '2026-01-01T00:00:00.000Z',
    fullPage: false,
    pageDriven: true,
  });

  assert.equal(result.code, 0);
  const printed = result.out.join('\n');
  assert.ok(printed.includes('pageDriven: true'), printed);
  assert.ok(!printed.includes('no browser was reached'), printed);
  assert.ok(!printed.includes('was not driven'), printed);
});

test('a page verb that drove no browser says so in words', async () => {
  const result = await driveWithResult({
    claimId: 'a-claim',
    tabId: 'a-tab',
    expiresAt: '2026-01-01T00:00:00.000Z',
    fullPage: false,
    pageDriven: false,
  });

  assert.equal(result.code, 0);
  const printed = result.out.join('\n');
  assert.ok(printed.includes('no browser was reached'), printed);
  assert.ok(printed.includes('was not driven'), printed);
});
