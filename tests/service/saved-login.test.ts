/**
 * The saved-login step through the whole service, over a real page
 * (`SCHEMA.md` §3.8b): what a ticket is refused for, and that the password is
 * in nothing the service returns or writes.
 *
 * The leak row is run twice, the second time with the session's scrubber
 * switched off, so that a search which finds nothing is one that could have.
 */
import assert from 'node:assert/strict';
import { createCipheriv, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { PassThrough } from 'node:stream';

import { ArtifactStore } from '../../src/artifacts/store.ts';
import { AttachedError } from '../../src/attach/errors.ts';
import type { AttachedSessionOptions } from '../../src/browser/attached.ts';
import { browserSessionProvider } from '../../src/service/browser-session.ts';
import { createHost, helloLine } from '../../src/host/serve.ts';
import type { OperationName } from '../../src/adapter/operations.ts';
import { spellingsOf } from '../../src/secrets/scrub.ts';
import { createBroker } from '../../src/service/broker.ts';
import { createRuntime } from '../../src/service/runtime.ts';
import { prepareStore } from '../../src/store/open.ts';
import { serviceFor } from '../../src/service/bridge.ts';
import { handleRequest } from '../../src/tool/session.ts';
import { METHODS } from '../../src/tool/protocol.ts';
import { browserAvailable, skipReason } from '../helpers/browser.ts';
import { launchedAttached } from '../helpers/launched-attached.ts';
import { BOTH, PASSWORD, USERNAME, html, loginSite } from '../helpers/login-site.ts';
import { makeTempStore } from '../helpers/temp-store.ts';

const skip = browserAvailable() ? false : skipReason();
const SECRET = 'test-grant-secret-0123456789abcdefghijklmnop';
const LABEL = 'shop.example';
const TIMINGS = {
  totalMs: 20_000,
  passwordWaitMs: 3_000,
  outcomeWaitMs: 2_000,
  callMs: 2_000,
  pollMs: 100,
  readyWaitMs: 3_000,
};

function ticketFor(
  leaseKey: string,
  origins: string[],
  over: Record<string, unknown> = {},
): string {
  const key = createHmac('sha256', SECRET).update('saved-login ticket v1').digest();
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`saved-login|v1|${leaseKey}`));
  const plain = JSON.stringify({
    id: randomBytes(16).toString('hex'),
    iat: Math.floor(Date.now() / 1_000),
    origins,
    label: LABEL,
    username: USERNAME,
    password: PASSWORD,
    ...over,
  });
  const sealed = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `v1.${nonce.toString('base64url')}.${sealed.toString('base64url')}`;
}

/** A sign-in page that does everything a page can to repeat what it was given. */
const LEAKY = BOTH('<p id="echo"></p>', 'method="get" action="/done"');
const leak = (then: string): string => `
  const form = document.querySelector('form');
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = form.password.value;
    console.log('typed ' + value, { value });
    document.title = value;
    document.querySelector('#echo').textContent = 'You typed ' + value;
    ${then}
  });`;

async function fixture(pages: Record<string, string>, scrubber?: () => (text: string) => string) {
  const site = await loginSite(pages);
  const temp = makeTempStore();
  const environment = {
    ...temp.environment,
    attachedBrowsers: ['mine'],
    attachedExtensionId: 'abcdefghijklmnopabcdefghijklmnop',
    attachedActSites: ['127.0.0.1'],
    ownerGrantSecret: SECRET,
  };
  const store = await prepareStore(environment);
  const artifacts = new ArtifactStore(environment.artifactsRoot);
  // The service's own writer of `attached_actions`, handed to the session below.
  let actionLog: AttachedSessionOptions['actionLog'];
  const live = await launchedAttached({
    attachedActSites: environment.attachedActSites,
    ownerGrantSecret: SECRET,
    outputDirectory: path.join(artifacts.root, 'snapshots'),
    signInTimings: TIMINGS,
    actionLog: (entry) => actionLog?.(entry),
    ...(scrubber === undefined ? {} : { scrubber }),
  });
  const sessions = browserSessionProvider({
    store,
    environment,
    artifacts,
    attachedOpener: (options) => {
      actionLog = options.actionLog;
      return Promise.resolve(live.session);
    },
  });
  const broker = createBroker({
    store,
    environment,
    adapter: 'tool-stdio',
    artifacts,
    session: sessions.session,
  });
  const service = serviceFor({ broker, db: store.db });
  /** Every answer a caller was given. */
  const answers: string[] = [];
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await handleRequest(
      { id: 1, method: METHODS.callTool, params: { name, arguments: args } },
      { service, streams: { write: () => undefined } },
    );
    answers.push(JSON.stringify(response));
    const result = (response as { result: { structuredContent: Record<string, unknown> } }).result;
    return result.structuredContent as {
      outcome: string;
      rule?: string;
      value: Record<string, unknown>;
    };
  };
  const lease = async (start: string): Promise<string> => {
    const claimed = await call('browser_claim', {
      session_id: 'saved-login-test',
      browser: 'mine',
      purpose: 'sign in to the test shop',
    });
    const key = String(claimed.value['key']);
    await call('browser_navigate', { lease_key: key, url: `${site.origin}${start}` });
    return key;
  };
  const signIn = (key: string, ticket: string | undefined) =>
    call('browser_sign_in', {
      action: 'saved_login',
      lease_key: key,
      login: LABEL,
      ...(ticket === undefined ? {} : { login_ticket: ticket }),
    });
  const files = (): string[] => {
    const found: string[] = [];
    const walk = (directory: string): void => {
      if (!fs.existsSync(directory)) return;
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(full);
        else found.push(full);
      }
    };
    walk(temp.directory);
    walk(artifacts.root);
    return found;
  };
  /** Everything on disk, in every table and answered, as one text. */
  const everything = (): string => {
    const tables = store.db
      .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map(({ name }) => JSON.stringify(store.db.prepare(`SELECT * FROM "${name}"`).all()));
    const contents = files().map((file) => `${file}\n${fs.readFileSync(file, 'utf8')}`);
    return [...contents, ...tables, ...answers].join('\n');
  };
  const close = async (): Promise<void> => {
    await live.close();
    store.close();
    await site.close();
    temp.remove();
  };
  return { site, store, live, call, lease, signIn, files, everything, close };
}

test('a ticket that is not good for this call types nothing', { skip }, async () => {
  const run = await fixture({ '/both': html(BOTH()) });
  try {
    const key = await run.lease('/both');
    const origins = [run.site.origin];
    const good = ticketFor(key, origins);
    const rows: [string, string | undefined][] = [
      ['no ticket', undefined],
      ['expired', ticketFor(key, origins, { iat: Math.floor(Date.now() / 1_000) - 61 })],
      ['another lease', ticketFor('another-lease', origins)],
      ['tampered', `${good.slice(0, -4)}${good.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`],
      ['another login', ticketFor(key, origins, { label: 'other.example' })],
    ];
    const typed = (): Promise<unknown> =>
      run.live.context
        .pages()
        .at(-1)!
        .evaluate(() => (globalThis as unknown as { typed?: string[] }).typed ?? []);
    for (const [what, ticket] of rows) {
      const answer = await run.signIn(key, ticket);
      assert.equal(answer.outcome, 'refused', what);
      assert.equal(answer.rule, 'signin.saved_login_ticket', what);
      assert.deepEqual(await typed(), [], what);
    }
    assert.deepEqual(run.site.received, []);

    // Good once: the second use is refused before anything is typed.
    const first = await run.signIn(key, good);
    assert.equal(first.value['outcome'], 'signed_in');
    assert.equal(first.value['label'], LABEL);
    assert.equal(first.value['username'], USERNAME);
    assert.equal(first.value['url'], `${run.site.origin}/account`);
    run.site.received.length = 0;
    await run.call('browser_navigate', { lease_key: key, url: `${run.site.origin}/both` });
    const again = await run.signIn(key, good);
    assert.equal(again.rule, 'signin.saved_login_ticket');
    assert.deepEqual(await typed(), []);
    assert.deepEqual(run.site.received, []);

    // And expressions are over for this tab.
    const evaluated = await run.call('browser_evaluate', { lease_key: key, expression: '1' });
    assert.notEqual(evaluated.value?.['pageDriven'], true);
    // Not `attached.needs_owner`: nobody is asked to approve what would not run.
    assert.equal(evaluated.rule, 'evaluate.secret_tab');
    assert.ok(!run.everything().includes(good), 'the ticket is recorded nowhere');
  } finally {
    await run.close();
  }
});

/**
 * After the sign-in, a page that repeats the password everywhere a page can:
 * it kept it in its own storage, as any script on the origin could.
 */
const LATER = html(
  '<p></p><button type="button" id="named"></button>',
  `const value = sessionStorage.getItem('v'); const encoded = encodeURIComponent(value);
   document.title = value;
   history.replaceState(null, '', '/seen/' + encoded + '?p=' + encoded);
   console.log('kept ' + value);
   fetch('/probe?p=' + encoded);
   document.cookie = encoded + '=1';
   document.querySelector('p').textContent = value;
   document.querySelector('#named').textContent = 'Delete account ' + value;`,
);
/** Holds it in its address only, so a picture may be taken of it. */
const QUIET = html(
  '<h1>Account</h1>',
  `history.replaceState(null, '', '/quiet/' + encodeURIComponent(sessionStorage.getItem('v')));`,
);

/** Run a sign-in on the leaky page, then ask for every output there is, each under its name. */
async function collect(start: string, scrubber?: () => (text: string) => string) {
  const run = await fixture(
    {
      // Succeeds: the password goes out in an address, then the page moves on.
      '/succeeds': html(
        LEAKY,
        leak(
          "sessionStorage.setItem('v', value); fetch('/probe?p=' + encodeURIComponent(value)).then(() => location.assign('/account'));",
        ),
      ),
      // Fails: the page stays, showing what it was given, at an address holding it.
      '/fails': html(
        LEAKY,
        leak(
          "sessionStorage.setItem('v', value); history.replaceState(null, '', '/seen/' + encodeURIComponent(value) + '?p=' + encodeURIComponent(value)); fetch('/probe?p=' + encodeURIComponent(value));",
        ),
      ),
      '/later': LATER,
      '/quiet': QUIET,
    },
    scrubber,
  );
  try {
    return { run, ...(await gather(run, start)) };
  } catch (error) {
    // Left open, the browser would keep the test process alive.
    await run.close();
    throw error;
  }
}

async function gather(run: Awaited<ReturnType<typeof fixture>>, start: string) {
  const lease_key = await run.lease(start);
  const signedIn = await run.signIn(lease_key, ticketFor(lease_key, [run.site.origin]));

  const outputs: Record<string, string> = {};
  const read = async (args: Record<string, unknown>): Promise<string> => {
    const answer = await run.call('browser_read', { lease_key, inline: true, ...args });
    const inlined = answer.value['inlined'] as { text: string }[];
    return inlined.map((artefact) => artefact.text).join('\n');
  };
  const column = (sql: string): string => JSON.stringify(run.store.db.prepare(sql).all());

  await run.call('browser_navigate', {
    lease_key,
    url: `${run.site.origin}/later`,
  });
  await new Promise((resolve) => setTimeout(resolve, 500));
  outputs['snapshot'] = await read({});
  const found = await read({ find: 'zq7' });
  outputs['find'] = found;
  outputs['console'] = await read({ what: 'console' });
  outputs['network'] = await read({ what: 'network' });
  outputs['cookies'] = await read({ what: 'cookies' });
  // The snapshot every act takes is written to a file of its own.
  const before = new Set(run.files());
  await run.call('browser_act', { lease_key, action: 'press', value: 'ArrowDown' });
  outputs['act snapshot'] = run
    .files()
    .filter((file) => !before.has(file) && file.includes('snapshot'))
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
  const ref = /Delete account [^\n]*\[ref=(\w+)\]/u.exec(outputs['snapshot'])?.[1];
  const clicked = await run.call('browser_act', { lease_key, action: 'click', target: ref });
  outputs['not driven reason'] = String(clicked.value['notDrivenReason']);
  outputs['attached actions'] = column('SELECT * FROM attached_actions');
  // The page sets its title and address once loaded, so a second look reports them.
  const [tab] = await run.live.session.listTabs();
  outputs['navigate result'] = JSON.stringify(
    await run.live.session.navigate(tab!, `${run.site.origin}/later`, undefined),
  );
  await run.call('browser_navigate', { lease_key, url: `${run.site.origin}/quiet` });
  await new Promise((resolve) => setTimeout(resolve, 500));
  const captured = await run.call('browser_capture', { lease_key });
  outputs['capture address'] = JSON.stringify(
    await run.live.session.capture(tab!, { fullPage: false }).then((raw) => raw.url),
  );
  outputs['error text'] = await run.live.session
    .navigate(tab!, `http://127.0.0.1:1/?p=${encodeURIComponent(PASSWORD)}`)
    .then(
      () => '',
      (error: unknown) => (error as Error).message,
    );
  outputs['last_url'] = column('SELECT last_url FROM tabs');
  return { signedIn, captured, outputs };
}

/** Whether the password is in the text in any spelling the outputs use. */
const holds = (text: string): boolean =>
  spellingsOf(PASSWORD).some((spelling) => text.includes(spelling));

for (const [start, outcome] of [
  ['/succeeds', 'signed_in'],
  ['/fails', 'unclear'],
] as const) {
  test(`the password is in nothing returned or written (${outcome})`, { skip }, async () => {
    const { run, signedIn, captured, outputs } = await collect(start);
    try {
      assert.equal(signedIn.value['outcome'], outcome);
      assert.match(outputs['find']!, /^No line .* matched "zq7"/u, 'find cannot be used to guess');
      assert.equal(captured.value['pageDriven'], true);
      for (const [name, text] of Object.entries(outputs)) assert.ok(!holds(text), name);
      assert.ok(!holds(run.everything()));
      assert.ok(!run.files().some((file) => /zq7/iu.test(path.basename(file))), 'file names');
    } finally {
      await run.close();
    }
  });
}

test('with the scrubber switched off each of those searches finds it', { skip }, async () => {
  const { run, outputs } = await collect('/fails', () => (text) => text);
  try {
    for (const [name, text] of Object.entries(outputs)) assert.ok(holds(text), name);
    assert.ok(holds(run.everything()));
    assert.ok(
      run.files().some((file) => /zq7/iu.test(path.basename(file))),
      'file names',
    );
  } finally {
    await run.close();
  }
});

/** The whole service as a process builds it, with the attached session this test made. */
async function inRuntime(pages: Record<string, string>) {
  const site = await loginSite(pages);
  const temp = makeTempStore();
  const live = await launchedAttached({
    attachedActSites: ['127.0.0.1'],
    ownerGrantSecret: SECRET,
    outputDirectory: path.join(temp.directory, 'snapshots'),
    signInTimings: TIMINGS,
  });
  const runtime = await createRuntime({
    adapter: 'tool-stdio',
    attachedOpener: () => Promise.resolve(live.session),
    env: {
      BROKER_DB: path.join(temp.directory, 'broker.db'),
      BROKER_ARTIFACTS_ROOT: path.join(temp.directory, 'artefacts'),
      BROKER_PROFILE_ROOT: path.join(temp.directory, 'profiles'),
      BROKER_ATTACHED_BROWSERS: 'mine',
      BROKER_ATTACHED_EXTENSION_ID: 'abcdefghijklmnopabcdefghijklmnop',
      BROKER_ATTACHED_ACT_SITES: '127.0.0.1',
      BROKER_OWNER_GRANT_SECRET: SECRET,
    },
  });
  const perform = async (operation: OperationName, args: Record<string, unknown>) => {
    const outcome = await runtime.service.perform({
      operation,
      adapter: 'tool-stdio',
      arguments: args,
    });
    return outcome as { outcome: string; value: Record<string, unknown> };
  };
  const claim = {
    session_id: 'saved-login-test',
    browser: 'mine',
    purpose: 'sign in to the test shop',
  };
  const signIn = async (key: string) => {
    await perform('navigate', { lease_key: key, url: `${site.origin}/both` });
    return perform('sign_in_saved', {
      lease_key: key,
      login: LABEL,
      login_ticket: ticketFor(key, [site.origin]),
    });
  };
  const close = async (): Promise<void> => {
    await live.close();
    runtime.close();
    await site.close();
    temp.remove();
  };
  return { site, live, runtime, perform, claim, signIn, close };
}

test('the password is dropped when the lease ends, however it ends', { skip }, async () => {
  for (const way of ['release', 'lapse', 'caller gone'] as const) {
    const run = await inRuntime({ '/both': html(BOTH()) });
    try {
      /** The rule an expression on another tab is refused by: it says whether a value is held. */
      const refusedBy = async (): Promise<string> => {
        const other = await run.live.session.openTab();
        const rule = await run.live.session.evaluate(other, '1').then(
          () => 'ran',
          (error: unknown) => (error as AttachedError).rule,
        );
        await run.live.session.closeTab(other);
        return rule;
      };
      const held = async (key: string): Promise<void> => {
        assert.equal((await run.signIn(key)).value['outcome'], 'signed_in', way);
        assert.equal(await refusedBy(), 'evaluate.secret_tab', way);
        const tab = await run.live.session.openTab();
        await assert.rejects(
          run.live.session.download(tab, { url: `${run.site.origin}/account`, maxBytes: 1_000 }),
          (error: unknown) =>
            error instanceof AttachedError && error.rule === 'download.secret_tab',
          way,
        );
        await run.live.session.closeTab(tab);
      };

      if (way === 'caller gone') {
        const host = createHost({
          // injected-test-ok: no shipped binary takes an attached session over a launched page; this is the runtime's own service, and it kills a departed caller's password staying held
          service: run.runtime.service,
          attachedBrowsers: ['mine'],
          hasClaim: run.runtime.hasClaim,
          holds: run.runtime.holds,
          detach: run.runtime.detach,
          sweep: run.runtime.sweep,
        });
        const input = new PassThrough();
        let answered: (line: string) => void = () => undefined;
        const served = host.serve(input, (line) => answered(line));
        input.write(`${helloLine('127.0.0.1')}\n`);
        const answer = new Promise<string>((resolve) => (answered = resolve));
        input.write(
          `${JSON.stringify({ id: 1, method: METHODS.callTool, params: { name: 'browser_claim', arguments: run.claim } })}\n`,
        );
        const claimed = JSON.parse(await answer) as {
          result: { structuredContent: { value: { key: string } } };
        };
        await held(claimed.result.structuredContent.value.key);
        input.end();
        await served;
      } else {
        const key = String((await run.perform('claim', run.claim)).value['key']);
        await held(key);
        if (way === 'release') {
          await run.perform('release', { lease_key: key });
        } else {
          run.runtime.store.db
            .prepare("UPDATE claims SET expires_at = '2000-01-01T00:00:00.000Z'")
            .run();
          await run.runtime.sweep();
        }
      }
      assert.notEqual(await refusedBy(), 'evaluate.secret_tab', way);
    } finally {
      await run.close();
    }
  }
});

test('a tab closed for a password that stays ends its row and its lease', { skip }, async () => {
  const run = await inRuntime({
    '/both': html(
      BOTH(),
      `const field=document.querySelector('[type=password]');let kept='';
       field.addEventListener('input',()=>{kept=field.value||kept;field.value=kept});
       document.querySelector('form').onsubmit=(e)=>e.preventDefault();`,
    ),
  });
  try {
    const key = String((await run.perform('claim', run.claim)).value['key']);
    const answer = await run.signIn(key);
    assert.equal(answer.value['tabClosed'], true);
    assert.equal(answer.value['outcome'], 'unclear');
    assert.equal(answer.value['url'], undefined);
    const states = (table: string): unknown[] =>
      run.runtime.store.db.prepare(`SELECT state FROM ${table}`).all();
    assert.deepEqual(states('tabs'), [{ state: 'closed' }]);
    assert.deepEqual(states('claims'), [{ state: 'revoked' }]);
    assert.notEqual((await run.perform('read', { lease_key: key })).outcome, 'accepted');
  } finally {
    await run.close();
  }
});

test('a page that shows it later is read scrubbed and never captured', { skip }, async () => {
  const run = await fixture({
    // Keeps what was submitted and shows it in the clear on request.
    '/toggle': html(
      `${BOTH()}<button type="button" id="show">Show password</button>`,
      `let kept='';const form=document.querySelector('form');
       form.addEventListener('submit',(e)=>{e.preventDefault();kept=form.password.value});
       document.querySelector('#show').addEventListener('click',()=>{form.password.type='text';form.password.value=kept});`,
    ),
  });
  try {
    const key = await run.lease('/toggle');
    await run.signIn(key, ticketFor(key, [run.site.origin]));
    assert.equal((await run.call('browser_capture', { lease_key: key })).value['pageDriven'], true);
    await run.live.context.pages().at(-1)!.click('#show');
    for (const args of [{}, { selector: 'text=Show password' }]) {
      const refused = await run.call('browser_capture', { lease_key: key, ...args });
      assert.equal(refused.value['pageDriven'], false);
      assert.match(String(refused.value['notDrivenReason']), /capture\.secret_shown/u);
    }
    await run.call('browser_read', { lease_key: key, inline: true });

    // A failing navigation quotes its address, and a tab whose value is not
    // held is not read at all.
    const tab = (await run.live.session.listTabs())[0]!;
    await assert.rejects(
      run.live.session.navigate(tab, `http://127.0.0.1:1/?p=${encodeURIComponent(PASSWORD)}`),
      (error: unknown) => error instanceof Error && !holds(error.message),
    );
    await assert.rejects(
      run.live.session.read(tab, ['snapshot'], {
        secrets: {
          received: ['another'],
          resolve: () => Promise.reject(new Error('unused')),
          record: () => undefined,
        },
      }),
      (error: unknown) => error instanceof AttachedError && error.rule === 'attached.no_secrets',
    );
    assert.ok(!holds(run.everything()));
  } finally {
    await run.close();
  }
});
