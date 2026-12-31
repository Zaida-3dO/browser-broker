/**
 * The saved-login step against a real page (`SCHEMA.md` §3.8b). Each refusal
 * checks that no password reached any field, not only what it said.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import type { TabHandle } from '../../src/browser/driver.ts';
import type { SignInTimings } from '../../src/browser/signin-flow.ts';
import { AttachedError } from '../../src/attach/errors.ts';
import { browserAvailable, skipReason } from '../helpers/browser.ts';
import { launchedAttached, type LaunchedAttached } from '../helpers/launched-attached.ts';
import { BOTH, EMAIL, PASS, PASSWORD, USERNAME, html, loginSite } from '../helpers/login-site.ts';

const skip = browserAvailable() ? false : skipReason();

const TIMINGS: SignInTimings = {
  totalMs: 20_000,
  passwordWaitMs: 3_000,
  outcomeWaitMs: 3_000,
  callMs: 2_000,
  pollMs: 100,
};

interface Run {
  readonly live: LaunchedAttached;
  readonly tab: TabHandle;
  readonly typing: string[];
  signIn(origins: string[]): ReturnType<LaunchedAttached['session']['signInSaved']>;
}

async function open(url: string, actSites = ['127.0.0.1']): Promise<Run> {
  const live = await launchedAttached({ attachedActSites: actSites, signInTimings: TIMINGS });
  const tab = await live.session.openTab();
  await live.pageOf(tab.driverTabId).goto(url);
  const typing: string[] = [];
  return {
    live,
    tab,
    typing,
    signIn: (origins) =>
      live.session.signInSaved(
        tab,
        { label: 'shop.example', username: USERNAME, password: PASSWORD, origins },
        (origin) => typing.push(origin),
      ),
  };
}

/** What every field of the page holds or ever held, as one string. */
const everTyped = (run: Run): Promise<string> =>
  run.live.pageOf(run.tab.driverTabId).evaluate(() => {
    const scope = globalThis as unknown as {
      typed?: string[];
      document: { querySelectorAll(s: string): Iterable<{ value: string }> };
    };
    const now = [...scope.document.querySelectorAll('input')].map((i) => i.value);
    return JSON.stringify([...(scope.typed ?? []), ...now]);
  });

test('two pages: a username, Next, then the password', { skip }, async () => {
  const site = await loginSite();
  const run = await open(`${site.origin}/two-step`);
  try {
    const result = await run.signIn([site.origin]);
    assert.deepEqual(result, { outcome: 'signed_in', url: `${site.origin}/account` });
    assert.deepEqual(site.received, [
      { path: '/step2', fields: { email: USERNAME } },
      { path: '/done', fields: { email: USERNAME, password: PASSWORD } },
    ]);
    assert.deepEqual(run.typing, [site.origin]);
  } finally {
    await run.live.close();
    await site.close();
  }
});

test('a page with its own value setter is given the right values', { skip }, async () => {
  const site = await loginSite();
  const run = await open(`${site.origin}/framework`);
  try {
    const result = await run.signIn([site.origin]);
    assert.equal(result.outcome, 'signed_in');
    assert.deepEqual(site.received, [
      { path: '/spa-done', fields: { email: USERNAME, password: PASSWORD } },
    ]);
  } finally {
    await run.live.close();
    await site.close();
  }
});

test(
  'a search box beside the form is ignored, and a field filled by something else is replaced',
  { skip },
  async () => {
    const site = await loginSite({
      '/filled': html(
        '<input type="search" name="email"><form action="/done" method="post">' +
          '<input type="email" name="email" value="someone@example.com">' +
          '<input type="password" name="password" value="another-password">' +
          '<input type="text" name="action"><input type="text" name="getAttribute">' +
          '<button>Sign in</button></form>',
      ),
    });
    const run = await open(`${site.origin}/filled`);
    try {
      const result = await run.signIn([site.origin]);
      assert.equal(result.outcome, 'signed_in');
      assert.equal(site.received[0]?.fields['password'], PASSWORD);
      assert.equal(site.received[0]?.fields['email'], USERNAME);
    } finally {
      await run.live.close();
      await site.close();
    }
  },
);

test('refused before the password is typed', { skip }, async () => {
  const elsewhere = await loginSite();
  const away = `${elsewhere.origin}/done`;
  const rows: [string, string, RegExp][] = [
    ['cross-origin action', BOTH('', `action="${away}" method="post"`), /sends to an address/u],
    [
      'cross-origin action behind an input named action',
      BOTH('<input name="action" value="x">', `action="${away}" method="post"`),
      /sends to an address/u,
    ],
    [
      'cross-origin formaction',
      `<form action="/done" method="post">${EMAIL}${PASS}<button formaction="${away}">Sign in</button></form>`,
      /button sends to an address/u,
    ],
    ['answer in another tab', BOTH('', 'action="/done" target="_blank"'), /other than this tab/u],
    ['two password fields', BOTH(PASS), /2 password fields/u],
    [
      'a new password',
      `<form action="/done">${EMAIL}<input type="password" autocomplete="new-password"><button>Sign in</button></form>`,
      /new password/u,
    ],
    [
      'no username beside it',
      `<form action="/done">${PASS}<button>Sign in</button></form>`,
      /no username field/u,
    ],
    ['outside a form', `${EMAIL}${PASS}<button>Sign in</button>`, /not inside a form/u],
    [
      'only another provider',
      `<form action="/done">${EMAIL}${PASS}<button>Sign in with another account</button></form>`,
      /no one submit button/u,
    ],
    [
      'a newsletter box only',
      `<form action="/join" class="newsletter">${EMAIL}<button>Continue</button></form>`,
      /no sign-in form/u,
    ],
    [
      'a username the page rewrites',
      BOTH() +
        '<script>document.querySelector("[name=email]").addEventListener("input",(e)=>{e.target.value="x"})</script>',
      /did not keep the value/u,
    ],
    [
      'a password the page cuts short',
      BOTH() +
        '<script>document.querySelector("[name=password]").addEventListener("input",(e)=>{e.target.value=e.target.value.slice(0,4)})</script>',
      /password field did not keep the value/u,
    ],
  ];
  const site = await loginSite(
    Object.fromEntries(rows.map(([, body], at) => [`/r${String(at)}`, html(body)])),
  );
  const live = await launchedAttached({ attachedActSites: ['127.0.0.1'], signInTimings: TIMINGS });
  try {
    for (const [at, [what, , message]] of rows.entries()) {
      const tab = await live.session.openTab();
      await live.pageOf(tab.driverTabId).goto(`${site.origin}/r${String(at)}`);
      await assert.rejects(
        live.session.signInSaved(
          tab,
          { label: 'shop.example', username: USERNAME, password: PASSWORD, origins: [site.origin] },
          () => undefined,
        ),
        (error: unknown) => error instanceof AttachedError && message.test(error.message),
        what,
      );
      const left = await everTyped({ live, tab } as Run);
      // The page that cuts the value short saw the start of it; nothing keeps any.
      if (what !== 'a password the page cuts short') assert.ok(!left.includes('zq7'), what);
      assert.equal(
        await live.pageOf(tab.driverTabId).evaluate(() => {
          const scope = globalThis as unknown as {
            document: { querySelector(s: string): { value: string } | null };
          };
          return scope.document.querySelector('[type=password]')?.value.includes('Pässw') ?? false;
        }),
        false,
        what,
      );
      await live.session.closeTab(tab);
    }
    assert.deepEqual(site.received, []);
    assert.deepEqual(elsewhere.received, []);
  } finally {
    await live.close();
    await site.close();
    await elsewhere.close();
  }
});

test('the wrong origin, or a host off the act list, types nothing', { skip }, async () => {
  const site = await loginSite();
  for (const [what, origins, actSites] of [
    ['wrong origin', ['https://shop.example'], ['127.0.0.1']],
    ['host off the list', [site.origin], ['shop.example']],
  ] as const) {
    const run = await open(`${site.origin}/both`, [...actSites]);
    try {
      await assert.rejects(
        run.signIn([...origins]),
        (error: unknown) =>
          error instanceof AttachedError && error.rule === 'signin.saved_login_origin',
        what,
      );
      assert.equal(await everTyped(run), '["",""]', what);
      assert.deepEqual(run.typing, [], what);
    } finally {
      await run.live.close();
    }
  }
  await site.close();
});

test('a redirect to another origin between the two pages gets no password', { skip }, async () => {
  const elsewhere = await loginSite();
  const site = await loginSite({
    '/start': html(
      `<form action="/next" method="get">${EMAIL}<button>Next</button></form>`,
      `document.querySelector('form').addEventListener('submit',(e)=>{e.preventDefault();location.assign('${elsewhere.origin}/step2')})`,
    ),
  });
  const run = await open(`${site.origin}/start`);
  try {
    await assert.rejects(
      run.signIn([site.origin]),
      (error: unknown) =>
        error instanceof AttachedError && error.rule === 'signin.saved_login_origin',
    );
    assert.ok(!(await everTyped(run)).includes('zq7'));
    assert.deepEqual(run.typing, []);
    assert.deepEqual(elsewhere.received, []);
  } finally {
    await run.live.close();
    await site.close();
    await elsewhere.close();
  }
});

test('the outcomes, and no field keeps the password', { skip }, async () => {
  const rows: [string, string, string, number][] = [
    [
      'a code field',
      '<form action="/done"><input name="otp" autocomplete="one-time-code"><button>Continue</button></form>',
      'code_needed',
      0,
    ],
    [
      'a human check',
      BOTH('<iframe title="captcha challenge" src="about:blank" width="300" height="80"></iframe>'),
      'human_check',
      0,
    ],
    ['an error shown', BOTH('', 'action="/refused" method="post"'), 'wrong_password', 1],
    [
      'emptied in place',
      BOTH() +
        '<script>document.querySelector("form").onsubmit=(e)=>{e.preventDefault();e.target.password.value=""}</script>',
      'wrong_password',
      0,
    ],
    [
      'a slow page',
      BOTH() + '<script>document.querySelector("form").onsubmit=(e)=>e.preventDefault()</script>',
      'unclear',
      0,
    ],
  ];
  const site = await loginSite({
    ...Object.fromEntries(rows.map(([, body], at) => [`/o${String(at)}`, html(body)])),
    '/refused': html(`<div role="alert">That password is incorrect.</div>${BOTH()}`),
  });
  try {
    for (const [at, [what, , outcome, submissions]] of rows.entries()) {
      const run = await open(`${site.origin}/o${String(at)}`);
      try {
        site.received.length = 0;
        const result = await run.signIn([site.origin]);
        assert.equal(result.outcome, outcome, what);
        assert.equal(site.received.length, submissions, what);
        const left = await run.live.pageOf(run.tab.driverTabId).evaluate(() => {
          const scope = globalThis as unknown as {
            document: { querySelectorAll(s: string): Iterable<{ value: string }> };
          };
          return [...scope.document.querySelectorAll('input')].map((i) => i.value).join('|');
        });
        assert.ok(!left.includes('zq7'), what);
        if (outcome === 'code_needed' || outcome === 'human_check') {
          assert.deepEqual(run.typing, [], what);
        }
      } finally {
        await run.live.close();
      }
    }
  } finally {
    await site.close();
  }
});

test('a password that cannot be cleared closes the tab', { skip }, async () => {
  const site = await loginSite({
    // Whatever is written back, the field keeps the password once it has had it.
    '/sticky': html(
      BOTH(),
      `const field=document.querySelector('[type=password]');let kept='';
       field.addEventListener('input',()=>{kept=field.value||kept;field.value=kept});
       document.querySelector('form').onsubmit=(e)=>e.preventDefault();`,
    ),
  });
  const run = await open(`${site.origin}/sticky`);
  try {
    const result = await run.signIn([site.origin]);
    assert.deepEqual(result, { outcome: 'unclear', tabClosed: true });
    assert.equal(run.live.context.pages().length, 0);
  } finally {
    await run.live.close();
    await site.close();
  }
});
