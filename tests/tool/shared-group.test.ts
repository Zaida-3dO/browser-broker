import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { removeDirectory } from '../helpers/remove-directory.ts';

/**
 * Real broker processes sharing one extension connection, and what is left
 * when one of them ends or is killed.
 *
 * `tests/attach/shared-host.test.ts` covers the routing in one process. What
 * needs processes is everything here: that they find each other through the
 * store, that a process which ends takes its own tabs and nobody else's, and
 * that killing the one holding the connection leaves the others an answer
 * rather than a wait. One walk, because each step is the next one's fixture.
 *
 * The person's browser is a Node process playing the extension
 * (`helpers/fake-attached-browser.ts`), so no browser starts. It completes no
 * navigation, which is why the calls below bound theirs and why a tab's
 * address is the fake's own.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const shim = path.resolve(here, '../../src/bin/broker-tool.ts');
const fakeBrowser = pathToFileURL(path.resolve(here, '../helpers/fake-attached-browser.ts')).href;

interface Reply {
  readonly outcome?: string;
  readonly message?: string;
  readonly value?: Record<string, unknown>;
}

class Chat {
  readonly child: ChildProcess;
  readonly exited: Promise<number | null>;
  key = '';
  readonly #waiting = new Map<number, (reply: Reply) => void>();
  #id = 0;

  constructor(env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [shim], { stdio: ['pipe', 'pipe', 'inherit'], env });
    this.exited = new Promise((resolve) => this.child.once('exit', resolve));
    createInterface({ input: this.child.stdout! }).on('line', (line) => {
      const { id, result } = JSON.parse(line) as {
        id: number;
        result?: { structuredContent?: Reply };
      };
      this.#waiting.get(id)?.(result?.structuredContent ?? {});
      this.#waiting.delete(id);
    });
  }

  call(name: string, args: Record<string, unknown>): Promise<Reply> {
    this.#id += 1;
    const id = this.#id;
    const params = { name, arguments: args };
    this.child.stdin!.write(`${JSON.stringify({ id, method: 'tools/call', params })}\n`);
    return new Promise((resolve) => this.#waiting.set(id, resolve));
  }

  /** Claim a lease and make the call that opens its tab. */
  async openTab(session: string): Promise<void> {
    const claimed = await this.call('browser_claim', {
      session_id: session,
      browser: 'attached',
      purpose: 'Sharing one tab group with the other chats.',
    });
    assert.equal(claimed.value?.['outcome'], 'granted', JSON.stringify(claimed));
    this.key = String(claimed.value?.['key']);
    await this.navigate(300);
    const status = await this.call('browser_status', { lease_key: this.key });
    assert.equal(status.value?.['url'], 'https://example.com/fake', 'the tab never opened');
  }

  navigate(waitMs: number): Promise<Reply> {
    return this.call('browser_navigate', {
      lease_key: this.key,
      url: 'https://example.com/',
      wait_ms: waitMs,
    });
  }
}

test('CHATS SHARE ONE GROUP: one ending takes its own tab, and the holder dying leaves an answer, not a wait', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-shared-group-'));
  const log = path.join(directory, 'browser.log');
  fs.writeFileSync(log, '');
  const env = {
    ...process.env,
    BROKER_DB: path.join(directory, 'broker.db'),
    BROKER_ARTIFACTS_ROOT: path.join(directory, 'artefacts'),
    BROKER_PROFILE_ROOT: path.join(directory, 'profiles'),
    BROKER_ATTACHED_BROWSERS: 'chrome',
    BROKER_ATTACHED_TABS: '5',
    BROKER_ATTACHED_EXTENSION_ID: 'abcdefghijklmnopabcdefghijklmnop',
    BROKER_BROWSER_CHROME_PATH: process.execPath,
    NODE_OPTIONS: `--import=${fakeBrowser}`,
    FAKE_BROWSER_LOG: log,
  };
  delete (env as NodeJS.ProcessEnv)['BROKER_ATTACHED_TOKEN'];
  delete (env as NodeJS.ProcessEnv)['BROKER_ATTACHED_GROUP_TITLE'];

  const seen = (method: string): Record<string, unknown>[] =>
    fs
      .readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry['method'] === method);
  const until = async (predicate: () => boolean, what: string): Promise<void> => {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`timed out waiting for ${what}`);
  };

  const chats: Chat[] = [];
  const start = (): Chat => {
    const chat = new Chat(env);
    chats.push(chat);
    return chat;
  };
  try {
    // The first chat to need the browser holds its connection. Three more
    // arrive at once and use it: one connection, so one group, by one name.
    const holder = start();
    await holder.openTab('chat-holder');
    const ending = start();
    const working = start();
    const idle = start();
    await Promise.all(
      [ending, working, idle].map((chat, index) => chat.openTab(`chat-${String(index)}`)),
    );
    assert.deepEqual(
      seen('connected').map((entry) => entry['title']),
      ['{"name":"Agents"}'],
      'the processes did not share one connection',
    );
    assert.equal(seen('chrome.tabs.create').length, 4);

    // A chat ends by its input closing, and exactly its own tab goes.
    ending.child.stdin!.end();
    assert.equal(await ending.exited, 0);
    await until(() => seen('chrome.tabs.remove').length > 0, 'the ended chat’s tab closing');
    for (const chat of [holder, working, idle]) {
      const status = await chat.call('browser_status', { lease_key: chat.key });
      assert.equal(status.value?.['url'], 'https://example.com/fake', 'another chat lost its tab');
    }
    assert.equal(seen('chrome.tabs.remove').length, 1);

    // The holder is killed while another chat's call is running, with nothing
    // given the chance to tidy up. The call answers, and says what ended.
    const interrupted = working.navigate(60_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const killedAt = Date.now();
    holder.child.kill('SIGKILL');
    const reply = await interrupted;
    assert.ok(Date.now() - killedAt < 10_000, 'the call waited for a connection that is gone');
    assert.equal(reply.value?.['pageDriven'], false);
    assert.match(
      String(reply.value?.['notDrivenReason']),
      /attached\.connection_lost.*claim again/,
    );

    // What is left in the store is a dead process's address. Both survivors
    // find it at once, one of them takes over, and each lease is refused in
    // words that say what to do.
    const survivors = [working, idle];
    for (const after of await Promise.all(survivors.map((chat) => chat.navigate(300)))) {
      assert.match(String(after.value?.['notDrivenReason']), /attached\.foreign_tab.*claim again/);
    }
    for (const chat of survivors) await chat.call('browser_release', { lease_key: chat.key });
    await Promise.all(survivors.map((chat, index) => chat.openTab(`again-${String(index)}`)));
    assert.equal(seen('connected').length, 2, 'the survivors are not sharing one connection');
    assert.equal(seen('chrome.tabs.create').length, 6);
  } finally {
    for (const chat of chats) chat.child.kill();
    await Promise.all(chats.map((chat) => chat.exited));
    await until(
      () => seen('disconnected').length === seen('connected').length,
      'the stand-in browsers ending',
    );
    removeDirectory(directory);
  }
});
