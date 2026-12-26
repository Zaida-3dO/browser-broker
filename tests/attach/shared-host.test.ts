import assert from 'node:assert/strict';
import test from 'node:test';

import { chromium, type Browser } from 'playwright-core';

import { connect } from '../../src/attach/session.ts';
import type { AttachedBridge, HostRecord } from '../../src/attach/session.ts';
import { connectWebSocket } from '../../src/attach/ws.ts';
import { FakeExtension } from './fake-extension.ts';

/**
 * One extension connection used by several broker processes, over the fake
 * extension: a bridge here is one process, and the record they agree through
 * is the store's row held in a variable. What only separate processes can show
 * — the row itself, a killed host — is `tests/tool/shared-group.test.ts`'s.
 *
 * Isolation is asserted on the extension's call log and on the other parties'
 * mirrors, never only on what the refused party was told.
 */

const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';

function sharedRecord(initial?: string): { value: string | undefined; as: HostRecord } {
  const state = {
    value: initial,
    as: {
      mayHost: true,
      read: () => state.value,
      claim: (seen: string | undefined, mine: string) => {
        if (state.value !== seen) return Promise.resolve(false);
        state.value = mine;
        return Promise.resolve(true);
      },
      clear: (mine: string) => {
        if (state.value === mine) state.value = undefined;
      },
    },
  };
  return state;
}

const bridgeOver = (host: HostRecord): Promise<AttachedBridge> =>
  connect({ clientName: 'Agents', extensionId: EXTENSION_ID, host });

async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const idsOf = (bridge: AttachedBridge): number[] => bridge.tabs().map((tab) => tab.id as number);

test('SEVERAL PROCESSES, ONE CONNECTION: each sees and drives only its own tabs, and takes only those with it', async () => {
  const record = sharedRecord();
  const host = await bridgeOver(record.as);
  // Joined before the extension is there: it waits for the handshake the host
  // waits for, and asks the person for nothing.
  const early = await bridgeOver(record.as);
  assert.deepEqual([host.joined, early.joined], [false, true]);

  const ext = await FakeExtension.connect(host.extensionEndpoint, {
    origin: `chrome-extension://${EXTENSION_ID}`,
  });
  ext.sendEvent('chrome.tabs.onCreated', [{ id: 7, url: 'https://example.com/picked' }]);
  await ext.initialize();
  const late = await bridgeOver(record.as);
  const parties = [host, early, late];
  const clients: Browser[] = [];
  try {
    for (const bridge of parties) {
      await bridge.waitForExtension(5_000);
      const client = await chromium.connectOverCDP(bridge.cdpEndpoint, { timeout: 15_000 });
      clients.push(client);
    }
    assert.deepEqual(parties.map(idsOf), [[7], [], []], 'the picked tab is the host’s alone');

    // All at once, because an answer to one party's create overlapping
    // another's is where ownership would go wrong.
    await Promise.all(clients.map((client) => client.contexts()[0]!.newPage()));
    const [ofHost, ofEarly, ofLate] = parties.map(idsOf) as [number[], number[], number[]];
    assert.deepEqual([ofHost.length, ofEarly.length, ofLate.length], [2, 1, 1]);
    assert.equal(new Set([...ofHost, ...ofEarly, ...ofLate]).size, 4, 'a tab has two owners');
    assert.deepEqual(
      clients.map((client) => client.contexts()[0]!.pages().length),
      [2, 1, 1],
      'a Playwright client was shown another process’s page',
    );

    // Commands that name somebody else's tab, spoken straight at the door the
    // way a guest's relay speaks. None may reach the extension.
    const door = await connectWebSocket(record.value ?? '');
    const answers: { id?: number; error?: string }[] = [];
    door.onMessage = (text) => answers.push(JSON.parse(text) as { id?: number });
    const before = ext.calls.length;
    const theirs = ofEarly[0] as number;
    const attempts: [string, unknown[]][] = [
      ['chrome.tabs.remove', [theirs]],
      ['chrome.debugger.attach', [{ tabId: theirs }, '1.3']],
      ['chrome.debugger.sendCommand', [{ tabId: theirs }, 'Runtime.evaluate', {}]],
      ['chrome.debugger.sendCommand', [{ tabId: ofHost[1] }, 'Network.getCookies', {}]],
      ['chrome.debugger.detach', [{ tabId: theirs }]],
    ];
    attempts.forEach(([method, params], id) => {
      door.send(JSON.stringify({ id, method, params }));
    });
    await waitFor(() => answers.filter((a) => a.id !== undefined).length === 5, 'five refusals');
    assert.ok(answers.filter((a) => a.id !== undefined).every((a) => a.error !== undefined));
    assert.equal(ext.calls.length, before, 'a command about another process’s tab went through');

    // Its own tab it may drive, but not into the person's browsing state.
    door.send(JSON.stringify({ id: 10, method: 'chrome.tabs.create', params: [{}] }));
    await waitFor(() => answers.some((a) => a.id === 10), 'the door’s own tab');
    const itsOwn = ext.lastCreatedTabId;
    const cookie = [{ tabId: itsOwn }, 'Network.setCookie', { name: 'a', value: 'b' }];
    door.send(JSON.stringify({ id: 11, method: 'chrome.debugger.sendCommand', params: cookie }));
    await waitFor(() => answers.some((a) => a.id === 11), 'the cookie refusal');
    assert.match(answers.find((a) => a.id === 11)?.error ?? '', /attached\.no_cookie_write/);
    assert.ok(!ext.calls.some((call) => call.params[1] === 'Network.setCookie'));

    // An event reaches its tab's owner. A popup belongs to the tab that opened
    // it; one that nothing ties to a process belongs to nobody.
    ext.sendEvent('chrome.tabs.onCreated', [{ id: 201, openerTabId: ofLate[0] }]);
    ext.sendEvent('chrome.tabs.onCreated', [{ id: 202 }]);
    await waitFor(() => late.isOurs(201), 'the popup at its opener’s owner');
    assert.ok(![host, early].some((bridge) => bridge.isOurs(201)));
    assert.ok(!parties.some((bridge) => bridge.isOurs(202)), 'a stray tab was given to somebody');

    // A process ends: its tabs close, a tab the person had already taken out
    // of the group does not, and a popup arriving late closes too.
    ext.sendEvent('chrome.tabs.onCreated', [{ id: 203, openerTabId: ofLate[0] }]);
    ext.sendEvent('chrome.tabs.onRemoved', [203]);
    await waitFor(() => idsOf(late).length === 2, 'the taken tab out of the mirror');
    late.close('the chat ended');
    const removed = (): number[] =>
      ext.calls
        .filter((call) => call.method === 'chrome.tabs.remove')
        .map((call) => call.params[0] as number);
    await waitFor(() => removed().length === 2, 'the ended process’s tabs closing');
    ext.sendEvent('chrome.tabs.onCreated', [{ id: 204, openerTabId: ofLate[0] }]);
    await waitFor(() => removed().length === 3, 'the late popup closing');
    assert.deepEqual(removed(), [...ofLate, 201, 204]);
    assert.deepEqual([host, early].map(idsOf), [ofHost, ofEarly], 'the others lost a tab');
    assert.ok(clients.slice(0, 2).every((client) => client.isConnected()));

    // The host ends: nobody is left holding a connection that looks alive.
    host.close('the host’s chat ended');
    await waitFor(() => !early.extensionConnected(), 'the guest hearing of it');
    await waitFor(() => !(clients[1] as Browser).isConnected(), 'the guest’s Playwright client');
    assert.equal(record.value, undefined, 'the record outlived the host');
    await assert.rejects(connectWebSocket(host.cdpEndpoint));
  } finally {
    for (const bridge of parties) bridge.close('test over');
    ext.close();
  }
});

test('WHO HOSTS: exactly one of several racing past a dead record, and never a process that will not stay', async () => {
  // A record whose process is gone: a port that was real and is closed now.
  const gone = await bridgeOver(sharedRecord().as);
  const dead = gone.cdpEndpoint;
  gone.close();

  const record = sharedRecord(dead);
  const brief = await bridgeOver({ ...record.as, mayHost: false });
  assert.equal(brief.joined, false);
  assert.equal(record.value, dead, 'a process that will not stay offered itself');

  const racers = await Promise.all([1, 2, 3, 4].map(() => bridgeOver(record.as)));
  const hosts = racers.filter((bridge) => !bridge.joined);
  try {
    assert.equal(hosts.length, 1, 'two processes each believe they hold the connection');
    assert.notEqual(record.value, dead);

    // A process that will not stay does join a host that is there.
    const visitor = await bridgeOver({ ...record.as, mayHost: false });
    assert.equal(visitor.joined, true);
    visitor.close();

    // The extension going away ends the sharing, though the process lives: the
    // next one to ask becomes the host rather than joining nothing.
    const ext = await FakeExtension.connect((hosts[0] as AttachedBridge).extensionEndpoint, {
      origin: `chrome-extension://${EXTENSION_ID}`,
    });
    await ext.initialize();
    await Promise.all(racers.map((bridge) => bridge.waitForExtension(5_000)));
    ext.close();
    await waitFor(() => racers.every((bridge) => !bridge.extensionConnected()), 'all told');
    const next = await bridgeOver(record.as);
    assert.equal(next.joined, false);
    next.close();
  } finally {
    for (const bridge of [brief, ...racers]) bridge.close();
  }
});

test('the door other processes join at refuses a page, and a wrong path', async () => {
  const record = sharedRecord();
  const host = await bridgeOver(record.as);
  try {
    const door = record.value ?? '';
    assert.ok(door !== host.cdpEndpoint && door !== host.extensionEndpoint);
    for (const [url, headers, status] of [
      [door, { Origin: 'https://example.com' }, 403],
      [door, { Origin: `chrome-extension://${EXTENSION_ID}` }, 403],
      [door, { Host: 'example.com' }, 403],
      [`${door}0`, {}, 404],
    ] as const) {
      await assert.rejects(
        connectWebSocket(url, headers),
        (error: unknown) => (error as { statusCode?: number }).statusCode === status,
      );
    }
  } finally {
    host.close();
  }
});
