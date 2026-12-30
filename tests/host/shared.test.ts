import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import type { BrokerService, OperationRequest } from '../../src/adapter/service-seam.ts';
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

/**
 * One walk through the shared process: two callers through real sockets, what
 * each leaves behind when it goes, and what the timer lets go of afterwards.
 */
test('callers share one service, give their attached tabs back on leaving, and the idle browser is let go', async () => {
  const performed: OperationRequest[] = [];
  let leases = 0;
  const service: BrokerService = {
    perform: (request) => {
      performed.push(request);
      if (request.operation !== 'claim') return Promise.resolve({ outcome: 'accepted', value: {} });
      leases += 1;
      const browser = String(request.arguments['browser']);
      return Promise.resolve({
        outcome: 'accepted',
        value: { key: `key-${String(leases)}`, browserId: browser },
      });
    },
  };

  let clock = 0;
  let connected = true;
  const actSites: (string | undefined)[] = [];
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
    useActSites: (raw) => actSites.push(raw),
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

  const call = async (id: number, browser: string): Promise<string[]> => {
    const input = new PassThrough();
    const answers: string[] = [];
    const first = await connect();
    assert.ok(first !== undefined);
    const done = forwardSession({
      input,
      write: (line) => answers.push(line),
      connect,
      first,
      actSites: 'example.com',
    });
    input.end(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
          name: 'browser_claim',
          arguments: { session_id: 's', browser, purpose: 'a shared claim' },
        },
      })}\n`,
    );
    await done;
    return answers;
  };

  try {
    const one = await call(1, 'desk');
    const two = await call(2, 'regular');
    await Promise.all(served);

    assert.equal(started, 1, 'the second caller found the first one listening');
    assert.match(one[0] ?? '', /key-1/u);
    assert.match(two[0] ?? '', /key-2/u);
    assert.deepEqual(actSites, ['example.com', 'example.com']);
    assert.deepEqual(
      performed
        .filter((request) => request.operation === 'release')
        .map((request) => request.arguments['lease_key']),
      ['key-1'],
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

test('the address changes with the configuration and not with the act list', () => {
  const at = (env: Record<string, string>): string => hostAddress(env, path.join('a', 'broker.db'));
  const base = { BROKER_ATTACHED_TABS: '3' };
  assert.equal(at(base), at({ ...base, BROKER_ATTACHED_ACT_SITES: 'example.com', OTHER: 'x' }));
  assert.notEqual(at(base), at({ BROKER_ATTACHED_TABS: '4' }));
});
