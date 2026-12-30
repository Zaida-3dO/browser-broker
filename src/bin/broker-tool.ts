#!/usr/bin/env node
import { readVersion, serviceUnavailable } from '../cli/index.ts';
import { browserChoiceGuidance } from '../config/browser-names.ts';
import { readEnvironment } from '../config/environment.ts';
import { BrokerError } from '../errors.ts';
import { ACT_SITES_VARIABLE, hostAddress } from '../host/address.ts';
import { connectHost, forwardSession, startHost } from '../host/forward.ts';
import { createRuntime } from '../service/runtime.ts';
import { linesFrom, serveSession } from '../tool/session.ts';

/**
 * The executable shim for the tool surface: **the process a caller spawns.**
 *
 * `MILESTONES.md` #27: the service is spawned by its caller, serves that
 * session, and exits with it. There is no port to bind, no daemon to start
 * and nothing to leave running — this file reads standard input until it
 * ends, and then the process has nothing left to do.
 *
 * With `BROKER_SHARED_PROCESS=on` that changes in one respect: this process
 * only carries lines to and from a shared one, which it starts when nobody has
 * (`host/forward.ts`), and serves the session itself when it cannot reach it.
 *
 * ── Why the loop is not in this file ────────────────────────────────────
 *
 * Everything above the streams lives in `session.ts` and is importable, so
 * the parity matrix drives the real handler in process rather than by
 * spawning something per case. `MILESTONES.md` reserves spawning for the case
 * where the process boundary is itself the thing under test — which is what
 * this file's own smoke test does, and it is the only thing that does.
 *
 * ── The service it serves ───────────────────────────────────────────────
 *
 * The real one, built the same way the command line builds its own
 * (`service/runtime.ts`), differing only in the adapter it records — §1.6
 * keeps one row per decision and one column saying which door it came in
 * through, and this door is `tool-stdio`.
 *
 * {@link serviceUnavailable} covers the one case where a service cannot be
 * built at all: opening the store is what can fail, and it fails with a rule
 * attached. Refusing every operation by name is the right answer there — a
 * caller that spawned this gets an honest refusal and the whole wire path
 * stays real — and it is reached only in that case, because a surface that
 * refused everything unconditionally would be unusable rather than degraded.
 *
 * **Human text never goes to standard output**, because standard output is
 * the protocol stream and one stray line would corrupt the framing for every
 * message after it. The startup refusal below therefore goes to the error
 * stream, and the session still serves — a caller mid-conversation gets
 * refusals it can read rather than a process that vanished. Those refusals
 * carry the startup rule, this build's version and the way out, because the
 * error stream is usually not read by anyone.
 */

const shared = await sharedHost();
if (shared === undefined) {
  await serveHere(process.stdin);
} else {
  const unsent = await forwardSession({
    input: process.stdin,
    write: (line) => process.stdout.write(`${line}\n`),
    connect: shared.connect,
    first: shared.first,
    actSites: process.env[ACT_SITES_VARIABLE],
  });
  if (unsent !== undefined) {
    process.stderr.write('the shared process is gone; serving from this one\n');
    await serveHere(unsent);
  }
}

/**
 * The shared process, when configured and reachable. Anything else, a bad
 * configuration included, is served from here, which says what is wrong.
 */
async function sharedHost() {
  try {
    const environment = readEnvironment();
    if (environment.sharedProcess !== true) return undefined;
    const address = hostAddress(process.env, environment.databasePath);
    const connect = () => connectHost(address, () => startHost(environment.sharedHostStart));
    const first = await connect();
    if (first === undefined) {
      process.stderr.write('the shared process could not be reached; serving from this one\n');
      return undefined;
    }
    return { connect, first };
  } catch {
    return undefined;
  }
}

/** A service of this process's own, for the length of the session. */
async function serveHere(input: AsyncIterable<string | Buffer>): Promise<void> {
  let runtime;
  let startupRefusal: { rule: string; message: string; version: string } | undefined;
  try {
    runtime = await createRuntime({ adapter: 'tool-stdio' });
  } catch (error) {
    if (!(error instanceof BrokerError)) {
      throw error;
    }
    process.stderr.write(`refused (${error.rule}): ${error.message}\n`);
    // The version only labels the refusal, so failing to read it must not turn
    // a readable refusal into a process that dies before it serves anything.
    startupRefusal = {
      rule: error.rule,
      message: error.message,
      version: await readVersion().catch(() => 'unknown'),
    };
  }

  try {
    await serveSession(linesFrom(input), {
      service: runtime?.service ?? serviceUnavailable(startupRefusal),
      ...(runtime === undefined
        ? {}
        : { browserGuide: browserChoiceGuidance(runtime.environment) }),
      streams: {
        write: (line) => process.stdout.write(`${line}\n`),
        log: (line) => process.stderr.write(`${line}\n`),
      },
    });
  } finally {
    runtime?.close();
  }
}
