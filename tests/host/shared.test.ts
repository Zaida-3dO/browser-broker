import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import type { BrokerService, OperationRequest } from '../../src/adapter/service-seam.ts';
import { actSiteSourceOf } from '../../src/config/act-sites.ts';
import { readEnvironment } from '../../src/config/environment.ts';
import { hostAddress } from '../../src/host/address.ts';
import { connectHost, forwardSession } from '../../src/host/forward.ts';
import { createHost, IDLE_BROWSER_MS, IDLE_HOST_MS } from '../../src/host/serve.ts';

const address = (): string => {
  const name = `broker-test-${randomUUID().slice(0, 8)}`;
  return process.platform === 'win32'
    ? // external-ref-ok-next-line: the platform's named-pipe namespace, not a machine path
      `\\\\.\\pipe\\${name}`
    : path.join(os.tmpdir(), `${name}.sock`);
};

const claimLine = (id: number, browser: string, purpose: string): string =>
  `${JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'browser_claim', arguments: { session_id: 's', browser, purpose } },
  })}\n`;

/**
 * One walk through the shared process: two callers at once through real
 * sockets, what each may act on, what each leaves behind when it goes, and what
 * the timer lets go of afterwards.
 */
test('callers share one service but not their act lists, give their attached tabs back on leaving, and the idle browser is let go', async () => {
  const environment = readEnvironment({
    env: { BROKER_ATTACHED_ACT_SITES: 'own.example' },
    homedir: () => os.tmpdir(),
    platform: 'linux',
  });
  const listed = actSiteSourceOf(environment);
  const performed: OperationRequest[] = [];
  const seen: [string, readonly string[]][] = [];
  let leases = 0;
  const service: BrokerService = {
    perform: async (request) => {
      performed.push(request);
      if (request.operation !== 'claim') return { outcome: 'accepted', value: {} };
      leases += 1;
      const key = `key-${String(leases)}`;
      // Answered a turn later, so another caller's call can arrive in between.
      await new Promise((resolve) => setImmediate(resolve));
      seen.push([String(request.arguments['purpose']), listed()]);
      return {
        outcome: 'accepted',
        value: { key, browserId: String(request.arguments['browser']) },
      };
    },
  };

  let clock = 0;
  let connected = true;
  const detached: string[] = [];
  const host = createHost({
    service,
    attachedBrowsers: ['desk'],
    hasClaim: () => false,
    holds: () => connected,
    detach: (browser) => {
      detached.push(browser);
      connected = false;
      return Promise.resolve();
    },
    sweep: () => Promise.resolve(),
    actSitesOf: (raw) => raw?.split(',') ?? [],
    now: () => clock,
  });

  const where = address();
  const served: Promise<void>[] = [];
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    served.push(
      host.serve(socket, (line) => socket.write(`${line}\n`)).then(() => void socket.end()),
    );
  });
  let started = 0;
  const connect = (): Promise<net.Socket | undefined> =>
    connectHost(where, () => {
      started += 1;
      server.listen(where);
    });

  const caller = async (actSites: string | undefined) => {
    const input = new PassThrough();
    const answers: string[] = [];
    const first = await connect();
    assert.ok(first !== undefined);
    const done = forwardSession({
      input,
      write: (line) => answers.push(line),
      connect,
      first,
      actSites,
    });
    return { input, answers, done };
  };

  try {
    const one = await caller('one.example');
    const two = await caller('two.example');
    const bare = await caller(undefined);
    one.input.write(claimLine(1, 'desk', 'one'));
    two.input.write(claimLine(2, 'regular', 'two'));
    bare.input.write(claimLine(3, 'regular', 'bare'));
    for (const each of [one, two, bare]) each.input.end();
    await Promise.all([one.done, two.done, bare.done]);
    await Promise.all(served);

    assert.equal(started, 1, 'the later callers found the first one listening');
    assert.match(one.answers[0] ?? '', /key-/u);
    assert.deepEqual(
      Object.fromEntries(seen),
      { one: ['one.example'], two: ['two.example'], bare: [] },
      "a caller with no list got another's, or the process's own",
    );
    assert.deepEqual(listed(), ['own.example'], 'outside a caller, the environment decides');
    assert.equal(
      performed.filter((request) => request.operation === 'release').length,
      1,
      'only the attached lease is given back; a launched one outlives its caller',
    );

    assert.equal(await host.tidy(), false);
    assert.deepEqual(detached, []);
    clock += IDLE_BROWSER_MS;
    assert.equal(await host.tidy(), false);
    assert.deepEqual(detached, ['desk']);
    clock += IDLE_HOST_MS;
    assert.equal(await host.tidy(), true);
  } finally {
    server.close();
  }
});

test('when the shared process is gone for good, the unsent calls are handed back whole', async () => {
  const gone = new PassThrough();
  const input = new PassThrough();
  const answers: string[] = [];
  const forwarding = forwardSession({
    input,
    write: (line) => answers.push(line),
    connect: () => Promise.resolve(undefined),
    first: gone,
    actSites: undefined,
  });
  // The connection ends before anything is sent over it.
  gone.end();
  gone.resume();
  await new Promise((resolve) => setTimeout(resolve, 20));

  // A character split between two chunks arrives as itself.
  const line = Buffer.from(claimLine(7, 'desk', 'a price in \u00a3'), 'utf8');
  const cut = line.indexOf(0xc2) + 1;
  input.write(line.subarray(0, cut));
  input.end(line.subarray(cut));

  const unsent = await forwarding;
  assert.ok(unsent !== undefined, 'the caller has nothing to serve from');
  const received: string[] = [];
  for await (const chunk of unsent) received.push(chunk);
  assert.equal(received.join(''), line.toString('utf8'));
});

test('the address changes with the configuration and not with the act list', () => {
  const at = (env: Record<string, string>): string => hostAddress(env, path.join('a', 'broker.db'));
  const base = { BROKER_ATTACHED_TABS: '3' };
  assert.equal(at(base), at({ ...base, BROKER_ATTACHED_ACT_SITES: 'example.com', OTHER: 'x' }));
  assert.notEqual(at(base), at({ BROKER_ATTACHED_TABS: '4' }));
});
