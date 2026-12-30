import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { browserChoiceGuidance } from '../../src/config/browser-names.ts';
import { attachedTokenFor } from '../../src/config/attached-token.ts';
import { readEnvironment } from '../../src/config/environment.ts';
import { BROWSER_CHOICE_GUIDANCE } from '../../src/browser/driver.ts';
import { StartupRefusal } from '../../src/errors.ts';
import { absolutePath, BACK } from '../helpers/paths.ts';

/**
 * The browser variables — the two lists, the attached trio, and the
 * refusals that are the specification.
 *
 * ── What this suite is for ──────────────────────────────────────────────
 *
 * `DECISIONS.md` §13i makes the configured browsers a bounded list per kind,
 * and the bound is the entire reason that is a different object from the
 * on-demand escape hatch §6 rejected. **So the cap and the refusals
 * are the load-bearing part, not the happy path** — a build that read the
 * lists correctly and enforced nothing would have reversed §6 by accident,
 * which is the specific outcome §6 names. §13n adds the attached kind with
 * its own cap and two tokens; §13s raises that cap to three and gives each
 * attached name the facts that make it a browser of its own — a profile
 * directory beside the binary — and refuses two names that resolve to one
 * browser. The same doctrine applies there with more force, because a
 * browser somebody did not mean to expose is the worst misconfiguration this
 * configuration file can produce.
 *
 * ── Why every refusal assertion names the offending entry ───────────────
 *
 * §6.3: *"refuse to start, naming the variable and what was expected."* For a
 * list, the useful half of "what was expected" is **which token failed** — a
 * caller told only that `BROKER_REGULAR_BROWSERS` is wrong has to work out
 * which of three names it meant. Each assertion below therefore matches the
 * offending name in the message, not merely that a refusal happened: a
 * refusal that fires with an unhelpful sentence would pass a bare
 * `assert.throws` and fail the requirement.
 */

const home = (): string => path.join(path.sep, 'home', 'someone');

/**
 * The reader under test, with the injection points a test needs and no more.
 *
 * `fileExists` is injectable for the same reason `browser-path.test.ts`
 * injects it: a test configuring two binaries must not depend on what happens
 * to be installed on the machine running it, in either direction.
 */
const read = (
  env: Record<string, string>,
  options: { fileExists?: (candidate: string) => boolean } = {},
): ReturnType<typeof readEnvironment> =>
  readEnvironment({ env, homedir: home, platform: 'linux', ...options });

/** The refusal, so its message can be read rather than merely its existence. */
function refusalFrom(env: Record<string, string>): StartupRefusal {
  try {
    read(env);
  } catch (error) {
    assert.ok(error instanceof StartupRefusal, 'a bad configuration refuses the spawn');
    return error;
  }
  assert.fail('the configuration was accepted and should have been refused');
}

// ── Defaults (§13i, §6.1: a fresh install runs with nothing set) ─────────

test('with nothing set there is one browser of each kind, named after its kind', () => {
  const environment = read({});
  assert.deepEqual([...environment.regularBrowsers], ['regular']);
  assert.deepEqual([...environment.privateBrowsers], ['private']);
});

// ── The lists ───────────────────────────────────────────────────────────

test('a list of names is read in the order it was written', () => {
  // Order is load-bearing: the FIRST entry is what an unstated `browser`
  // resolves to (§3.2), so a reader that sorted or de-ordered the list would
  // silently change which browser a defaulting caller gets.
  const environment = read({ BROKER_REGULAR_BROWSERS: 'checkout,admin,regular' });
  assert.deepEqual([...environment.regularBrowsers], ['checkout', 'admin', 'regular']);
});

test('surrounding whitespace is trimmed, so a readable list is a legal one', () => {
  const environment = read({ BROKER_PRIVATE_BROWSERS: ' private , scratch ' });
  assert.deepEqual([...environment.privateBrowsers], ['private', 'scratch']);
});

test('the two lists are independent — configuring one leaves the other at its default', () => {
  const environment = read({ BROKER_REGULAR_BROWSERS: 'a,b' });
  assert.deepEqual([...environment.regularBrowsers], ['a', 'b']);
  assert.deepEqual([...environment.privateBrowsers], ['private']);
});

// ── The refusals, each naming the offending entry ────────────────────────

test('a duplicate within one list is refused, naming the repeated entry', () => {
  // Two entries naming one browser is one browser, so a list that reads as
  // three and launches two is a configuration whose count nobody can trust.
  const refusal = refusalFrom({ BROKER_REGULAR_BROWSERS: 'alpha,beta,beta' });
  assert.match(refusal.message, /beta/);
  assert.match(refusal.message, /BROKER_REGULAR_BROWSERS/);
});

test('the same name in both lists is refused, naming the name', () => {
  // The name is the lease-time key (§3.2), so a name in both kinds has no
  // single answer to *which browser is this*.
  const refusal = refusalFrom({
    BROKER_REGULAR_BROWSERS: 'shared,alpha',
    BROKER_PRIVATE_BROWSERS: 'shared',
  });
  assert.match(refusal.message, /shared/);
  assert.match(refusal.message, /BROKER_REGULAR_BROWSERS/);
  assert.match(refusal.message, /BROKER_PRIVATE_BROWSERS/);
});

test('a fourth name in one list is refused, and the cap is stated', () => {
  // **The bound is what keeps §6's fear away**, so this is the assertion that
  // stands between a bounded list and "as many as are asked for".
  const refusal = refusalFrom({ BROKER_REGULAR_BROWSERS: 'a,b,c,d' });
  assert.match(refusal.message, /3/);
  assert.match(refusal.message, /BROKER_REGULAR_BROWSERS/);
});

test('exactly three is accepted, so the cap is three rather than two', () => {
  // The boundary in the passing direction. Without it, an off-by-one that
  // refused at three would be invisible to the test above.
  const environment = read({ BROKER_REGULAR_BROWSERS: 'a,b,c' });
  assert.equal(environment.regularBrowsers.length, 3);
});

test('the cap is per list, not a shared total — three and three is accepted', () => {
  // Per-list deliberately: one shared total could be spent entirely on
  // signed-in browsers, leaving no clean-room browser at all, and clean-room
  // is the kind that cannot be substituted for.
  const environment = read({
    BROKER_REGULAR_BROWSERS: 'a,b,c',
    BROKER_PRIVATE_BROWSERS: 'd,e,f',
  });
  assert.equal(environment.regularBrowsers.length, 3);
  assert.equal(environment.privateBrowsers.length, 3);
});

test('an empty entry is refused rather than read as a shorter list', () => {
  // `a,,b` is a typo rather than a two-entry list, and reading it as one
  // would silently run a configuration nobody wrote.
  const refusal = refusalFrom({ BROKER_REGULAR_BROWSERS: 'a,,b' });
  assert.match(refusal.message, /BROKER_REGULAR_BROWSERS/);
});

test('a set-but-empty list is refused rather than falling back to the default', () => {
  // §6.3: somebody set the variable and meant something by it, and no browser
  // is the one thing it cannot mean.
  const refusal = refusalFrom({ BROKER_REGULAR_BROWSERS: '   ' });
  assert.match(refusal.message, /BROKER_REGULAR_BROWSERS/);
});

test('a name longer than 32 characters is refused, naming the entry', () => {
  // The name is also a profile DIRECTORY name (§ above), so an unbounded
  // name is an unbounded path component. 33 characters is the boundary in
  // the refusing direction — one past the cap.
  const tooLong = 'a'.repeat(33);
  const refusal = refusalFrom({ BROKER_REGULAR_BROWSERS: tooLong });
  assert.match(refusal.message, new RegExp(tooLong));
  assert.match(refusal.message, /32/);
});

test('a name that is not a usable word is refused, naming it', () => {
  // The name is a store key, a profile DIRECTORY name and the word a caller
  // types, so it has to be legal in all three. Refusing here, once, is the
  // only place the refusal can name what was wrong — elsewhere it surfaces as
  // a filesystem error naming neither the variable nor the value.
  for (const bad of ['Regular', 'has space', '1st', 'with/slash', '..']) {
    const refusal = refusalFrom({ BROKER_REGULAR_BROWSERS: bad });
    assert.match(
      refusal.message,
      new RegExp(bad.replace(/[.*+?^${}()|[\]\\/]/gu, String.raw`\$&`)),
      `the refusal for ${JSON.stringify(bad)} names the entry`,
    );
  }
});

test('a path separator in a name is refused, so a name cannot escape the profile root', () => {
  // The consequence worth stating on its own: a profile directory is the
  // configured root plus the browser's name, so a name carrying a separator
  // would place a profile outside the root.
  refusalFrom({ BROKER_PRIVATE_BROWSERS: '../elsewhere' });
});

// ── The attached trio (§13n) ─────────────────────────────────────────────
//
// A placeholder extension id of the right shape, used by every passing case
// below: the first sixteen letters of the alphabet Chrome assigns extension
// ids (`a` through `p`), written out twice. The shape is what the check is
// about, and this is not a real extension.
const GOOD_EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';

test('with nothing set there is no attached browser at all, and the cap is at its default', () => {
  // **Empty is the capability off**, and this is the configuration every
  // existing installation is in: nothing listens for an attach, and no
  // browser on this machine is reachable this way.
  const environment = read({});
  assert.deepEqual([...environment.attachedBrowsers], []);
  assert.equal(environment.attachedTabs, 3);
  assert.equal(environment.attachedExtensionId, undefined);
  assert.equal(environment.attachedToken, undefined);
});

test('one attached browser with an extension id is read', () => {
  const environment = read({
    BROKER_ATTACHED_BROWSERS: 'desktop',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
  });
  assert.deepEqual([...environment.attachedBrowsers], ['desktop']);
  assert.equal(environment.attachedExtensionId, GOOD_EXTENSION_ID);
});

test('a fourth attached name is refused, and the cap is stated', () => {
  // §13s raised the cap from one to three, and the cap is still the cap:
  // the bound is what keeps §6's fear away, so a fourth name is refused
  // rather than truncated. The list reader runs before any fact check, so
  // these bare names reach the cap refusal.
  const refusal = refusalFrom({
    BROKER_ATTACHED_BROWSERS: 'desktop,laptop,tablet,server',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
  });
  assert.match(refusal.message, /BROKER_ATTACHED_BROWSERS/);
  assert.match(refusal.message, /the most it may name is 3/);
});

test('exactly three attached names is accepted, so the cap is three rather than two', () => {
  // The passing-side boundary. Without it, the refusal above cannot tell an
  // off-by-one from the decision. Each name carries a profile directory of
  // its own, so the three are three browsers and not one browser described
  // three times — the distinctness rule below pins that half.
  const environment = read({
    BROKER_ATTACHED_BROWSERS: 'desktop,laptop,tablet',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
    BROKER_BROWSER_DESKTOP_PROFILE: 'Default',
    BROKER_BROWSER_LAPTOP_PROFILE: 'Profile 1',
    BROKER_BROWSER_TABLET_PROFILE: 'Profile 2',
  });
  assert.equal(environment.attachedBrowsers.length, 3);
});

// ── Two names, one browser: the distinctness rule (§13s) ─────────────────
//
// The rule the lifted cap depends on. A name is what a caller claims by, the
// store's key and the tab group's label; two names whose binary and profile
// directory agree are one browser described twice, and the list would say a
// number it does not have — the name-list reader's duplicate refusal, one
// level over. So it is refused at startup, and the sentence carries the way
// out rather than only the complaint.

test('two attached names over one browser are refused, naming both and the way out', () => {
  const refusal = refusalFrom({
    BROKER_ATTACHED_BROWSERS: 'desktop,laptop',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
  });
  assert.match(refusal.message, /desktop/);
  assert.match(refusal.message, /laptop/);
  assert.match(refusal.message, /same browser/);
  // The way out is in the sentence: a profile directory of each one's own, a
  // different binary, or one name.
  assert.match(refusal.message, /BROKER_BROWSER_<NAME>_PROFILE/);
  assert.match(refusal.message, /BROKER_BROWSER_<NAME>_PATH/);
});

test('two attached names given the same explicit profile are refused too', () => {
  // The comparison is on the facts, not on their absence: two names both
  // pointed at one named profile are the same browser however explicitly.
  const refusal = refusalFrom({
    BROKER_ATTACHED_BROWSERS: 'desktop,laptop',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
    BROKER_BROWSER_DESKTOP_PROFILE: 'Default',
    BROKER_BROWSER_LAPTOP_PROFILE: 'Default',
  });
  assert.match(refusal.message, /desktop/);
  assert.match(refusal.message, /laptop/);
});

test('two attached names with different profile directories are two browsers', () => {
  // The owner's configuration: one binary, two profiles, two names. This is
  // the passing side of the distinctness rule — without it, a build that
  // refused every second name would pass the refusals above.
  const environment = read({
    BROKER_ATTACHED_BROWSERS: 'desktop,laptop',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
    BROKER_BROWSER_DESKTOP_PROFILE: 'Default',
    BROKER_BROWSER_LAPTOP_PROFILE: 'Profile 1',
  });
  assert.deepEqual([...environment.attachedBrowsers], ['desktop', 'laptop']);
  assert.equal(environment.attachedProfiles.get('desktop'), 'Default');
  assert.equal(environment.attachedProfiles.get('laptop'), 'Profile 1');
});

test('two attached names with different binaries are two browsers, profile directories optional', () => {
  // The other owner configuration: two browsers, each with its own binary,
  // each on its own default profile. The rule is distinctness of the
  // (binary, profile) pair — not "every name must carry a profile".
  const one = absolutePath('opt', 'a-browser', 'browser');
  const other = absolutePath('opt', 'another-browser', 'browser');
  const environment = read(
    {
      BROKER_ATTACHED_BROWSERS: 'desktop,laptop',
      BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
      BROKER_BROWSER_DESKTOP_PATH: one,
      BROKER_BROWSER_LAPTOP_PATH: other,
    },
    { fileExists: () => true },
  );
  assert.equal(environment.browserPaths.get('desktop'), one);
  assert.equal(environment.browserPaths.get('laptop'), other);
  assert.equal(environment.attachedProfiles.size, 0);
});

test('one attached name with a profile and one without are two browsers', () => {
  // The indeterminate pair the rule lets through: one name says which
  // profile, the other says nothing and takes the browser's own default.
  // The configuration said something about one and nothing about the other;
  // refusing would be refusing a configuration nobody can be told is wrong.
  const environment = read({
    BROKER_ATTACHED_BROWSERS: 'desktop,laptop',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
    BROKER_BROWSER_LAPTOP_PROFILE: 'Profile 1',
  });
  assert.equal(environment.attachedProfiles.size, 1);
});

// ── The profile family: BROKER_BROWSER_<NAME>_PROFILE (§13s) ─────────────

test('an unset profile leaves the name absent from the map — the browser’s own default profile', () => {
  const environment = read({
    BROKER_ATTACHED_BROWSERS: 'desktop',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
  });
  assert.equal(environment.attachedProfiles.get('desktop'), undefined);
});

test('a configured profile directory is kept as written, spaces included', () => {
  // The value is the browser's own word for one of its profiles — `Profile 1`
  // is a name the browser mints, and rewriting it is a guess about what the
  // operator typed. Trimmed at the ends, verbatim in between.
  const environment = read({
    BROKER_ATTACHED_BROWSERS: 'desktop',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
    BROKER_BROWSER_DESKTOP_PROFILE: '  Profile 1  ',
  });
  assert.equal(environment.attachedProfiles.get('desktop'), 'Profile 1');
});

test('a blank profile refuses, naming the variable and saying what unset means', () => {
  const refusal = refusalFrom({
    BROKER_ATTACHED_BROWSERS: 'desktop',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
    BROKER_BROWSER_DESKTOP_PROFILE: '   ',
  });
  assert.match(refusal.message, /BROKER_BROWSER_DESKTOP_PROFILE/);
  assert.match(refusal.message, /default profile/);
});

test('a profile carrying a null byte refuses, naming the variable', () => {
  const refusal = refusalFrom({
    BROKER_ATTACHED_BROWSERS: 'desktop',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
    BROKER_BROWSER_DESKTOP_PROFILE: `Default${String.fromCharCode(0)}`,
  });
  assert.match(refusal.message, /BROKER_BROWSER_DESKTOP_PROFILE/);
});

test('a profile carrying a path separator refuses — it is not a name inside the user-data directory', () => {
  for (const bad of ['Default/Profile 1', `..${BACK}elsewhere`, 'a/b/c']) {
    const refusal = refusalFrom({
      BROKER_ATTACHED_BROWSERS: 'desktop',
      BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
      BROKER_BROWSER_DESKTOP_PROFILE: bad,
    });
    assert.match(refusal.message, /BROKER_BROWSER_DESKTOP_PROFILE/, `${bad}`);
  }
});

test('a profile that is only a dot segment refuses', () => {
  // `.` and `..` carry no separator but are not names inside any directory.
  for (const bad of ['.', '..']) {
    const refusal = refusalFrom({
      BROKER_ATTACHED_BROWSERS: 'desktop',
      BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
      BROKER_BROWSER_DESKTOP_PROFILE: bad,
    });
    assert.match(refusal.message, /BROKER_BROWSER_DESKTOP_PROFILE/, `${bad}`);
  }
});

test('a profile variable for a configured launched browser refuses, naming the variable', () => {
  // A launched browser's profile directory is computed from the profile root
  // and its name (§1.2), so there is nothing to select — and a configured
  // value that is quietly ignored is worse than an absent one, because the
  // operator believes the mechanism is live.
  const signedIn = refusalFrom({ BROKER_BROWSER_REGULAR_PROFILE: 'Default' });
  assert.match(signedIn.message, /BROKER_BROWSER_REGULAR_PROFILE/);
  const cleanRoom = refusalFrom({ BROKER_BROWSER_PRIVATE_PROFILE: 'Default' });
  assert.match(cleanRoom.message, /BROKER_BROWSER_PRIVATE_PROFILE/);
});

test('a profile variable naming a browser nothing configured is ignored, not refused', () => {
  // §6.3, the same rule the binary family is left by: a leftover from a
  // renamed browser is not a reason to refuse to start.
  const environment = read({
    BROKER_ATTACHED_BROWSERS: 'desktop',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
    BROKER_BROWSER_NOTCONFIGURED_PROFILE: 'Default',
  });
  assert.equal(environment.attachedProfiles.size, 0);
});

test('an attached name also written in a regular list is refused, naming both keys', () => {
  const refusal = refusalFrom({
    BROKER_REGULAR_BROWSERS: 'desktop',
    BROKER_ATTACHED_BROWSERS: 'desktop',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
  });
  assert.match(refusal.message, /desktop/);
  assert.match(refusal.message, /BROKER_REGULAR_BROWSERS/);
  assert.match(refusal.message, /BROKER_ATTACHED_BROWSERS/);
});

test('an attached name also written in a private list is refused, naming both keys', () => {
  const refusal = refusalFrom({
    BROKER_PRIVATE_BROWSERS: 'desktop',
    BROKER_ATTACHED_BROWSERS: 'desktop',
    BROKER_ATTACHED_EXTENSION_ID: GOOD_EXTENSION_ID,
  });
  assert.match(refusal.message, /desktop/);
  assert.match(refusal.message, /BROKER_PRIVATE_BROWSERS/);
  assert.match(refusal.message, /BROKER_ATTACHED_BROWSERS/);
});

test('a set-but-empty attached list is the capability off, not a refusal', () => {
  // The asymmetry against the set-but-empty regular list is deliberate.
  // That refusal rests on the list having something to fall back to; a list
  // whose default is EMPTY has exactly one thing blank can mean — *none*.
  const environment = read({ BROKER_ATTACHED_BROWSERS: '   ' });
  assert.deepEqual([...environment.attachedBrowsers], []);
});

test('the attached tab cap can be set, like every other declared number', () => {
  const environment = read({ BROKER_ATTACHED_TABS: '1' });
  assert.equal(environment.attachedTabs, 1);
});

test('a zero or unreadable attached tab cap refuses, naming the variable', () => {
  for (const bad of ['0', 'lots']) {
    const refusal = refusalFrom({ BROKER_ATTACHED_TABS: bad });
    assert.match(refusal.message, /BROKER_ATTACHED_TABS/);
  }
});

test('an attached browser with no extension id refuses, naming both variables', () => {
  // The list says *listen for an attach*; the id is what an attach is
  // addressed to. Nothing can satisfy the configuration, so it refuses here
  // rather than failing a caller mid-lease.
  const refusal = refusalFrom({ BROKER_ATTACHED_BROWSERS: 'desktop' });
  assert.match(refusal.message, /BROKER_ATTACHED_BROWSERS/);
  assert.match(refusal.message, /BROKER_ATTACHED_EXTENSION_ID/);
  assert.match(refusal.message, /desktop/);
});

test('an extension id of the wrong shape refuses even when nothing is attached', () => {
  // §6.3's rule is about the value being unreadable, not about the
  // capability being live — and the shape is worth getting right while it
  // is still free to fix.
  for (const bad of ['short', 'a'.repeat(31), 'a'.repeat(33), 'q'.repeat(32), 'A'.repeat(32)]) {
    const refusal = refusalFrom({ BROKER_ATTACHED_EXTENSION_ID: bad });
    assert.match(refusal.message, /BROKER_ATTACHED_EXTENSION_ID/);
  }
});

test('a bad extension id refuses without quoting the value', () => {
  // The no-echo discipline the token is held to, kept uniform across the
  // attach variables rather than argued per one.
  const refusal = refusalFrom({ BROKER_ATTACHED_EXTENSION_ID: 'definitely-not-an-extension-id' });
  assert.doesNotMatch(refusal.message, /definitely/);
});

test('a blank attached token refuses rather than being read as no token', () => {
  // Unset says the relay accepts unauthenticated attaches. A set-but-blank
  // value says something somebody wrote and then deleted, and the two
  // should not be confused.
  const refusal = refusalFrom({ BROKER_ATTACHED_TOKEN: '  ' });
  assert.match(refusal.message, /BROKER_ATTACHED_TOKEN/);
});

test('the attached token is kept exactly as written, whitespace included', () => {
  // Trimming a secret is a guess about what the operator typed. The value
  // goes to the relay verbatim, or nowhere at all.
  const environment = read({ BROKER_ATTACHED_TOKEN: ' token-with-spaces ' });
  assert.equal(environment.attachedToken, ' token-with-spaces ');
});

test('a token carrying a null byte refuses, without echoing the token', () => {
  const refusal = refusalFrom({ BROKER_ATTACHED_TOKEN: 's\u0000cret-value' });
  assert.match(refusal.message, /BROKER_ATTACHED_TOKEN/);
  assert.doesNotMatch(refusal.message, /cret-value/);
});

// ── Per-browser tokens and names ─────────────────────────────────────────

const TWO = {
  BROKER_ATTACHED_BROWSERS: 'one,two',
  BROKER_ATTACHED_EXTENSION_ID: 'abcdefghijklmnopabcdefghijklmnop',
  BROKER_BROWSER_ONE_PROFILE: 'Default',
  BROKER_BROWSER_TWO_PROFILE: 'Profile 1',
};

test('each attached browser is sent its own token, and never another profile the shared one', () => {
  const cases: readonly [string, Record<string, string>, (string | undefined)[]][] = [
    ['own beats shared', { BROKER_BROWSER_ONE_TOKEN: 'first' }, ['first', undefined]],
    [
      'an empty line is unset',
      { BROKER_BROWSER_ONE_TOKEN: 'first', BROKER_BROWSER_TWO_TOKEN: '' },
      ['first', undefined],
    ],
    ['one each', { BROKER_BROWSER_ONE_TOKEN: 'a', BROKER_BROWSER_TWO_TOKEN: 'b' }, ['a', 'b']],
    [
      'the copied assignment is taken off',
      { BROKER_BROWSER_ONE_TOKEN: 'PLAYWRIGHT_MCP_EXTENSION_TOKEN=a' },
      ['a', undefined],
    ],
    ['shared alone over two profiles goes to neither', {}, [undefined, undefined]],
  ];
  for (const [label, extra, expected] of cases) {
    const environment = read({ ...TWO, BROKER_ATTACHED_TOKEN: 'shared', ...extra });
    assert.deepEqual(
      ['one', 'two'].map((browser) => attachedTokenFor(environment, browser)),
      expected,
      label,
    );
  }
  const sole = read({
    BROKER_ATTACHED_BROWSERS: 'one',
    BROKER_ATTACHED_EXTENSION_ID: TWO.BROKER_ATTACHED_EXTENSION_ID,
    BROKER_ATTACHED_TOKEN: 'shared',
  });
  assert.equal(attachedTokenFor(sole, 'one'), 'shared');

  const refusal = refusalFrom({ BROKER_BROWSER_REGULAR_TOKEN: 'misplaced-value' });
  assert.match(refusal.message, /BROKER_BROWSER_REGULAR_TOKEN/);
  assert.doesNotMatch(refusal.message, /misplaced/);
});

test('labels, uses, aliases and the default are read, and one word never means two browsers', () => {
  const environment = read({
    ...TWO,
    BROKER_BROWSER_ONE_LABEL: 'First Desk',
    BROKER_BROWSER_ONE_USE: 'for most work',
    BROKER_BROWSER_ONE_ALIASES: 'old-name, older',
    BROKER_BROWSER_TWO_LABEL: '',
    BROKER_DEFAULT_BROWSER: 'one',
  });
  assert.equal(environment.defaultBrowser, 'one');
  assert.deepEqual([...(environment.browserLabels ?? [])], [['one', 'First Desk']]);
  assert.equal(environment.browserAliases?.get('older'), 'one');

  const guide = browserChoiceGuidance(environment);
  assert.match(guide, /^Omit this for the default, "First Desk" \(one\)/u);
  const order = ['1) one', '2) two', '3) private', '4) regular'].map((word) => guide.indexOf(word));
  assert.ok(
    order.every((at, index) => at > (order[index - 1] ?? -1)),
    guide,
  );
  assert.equal(browserChoiceGuidance(read({})), BROWSER_CHOICE_GUIDANCE);

  const refused: Record<string, string>[] = [
    { BROKER_BROWSER_TWO_ALIASES: 'one' },
    { BROKER_BROWSER_TWO_ALIASES: 'private' },
    { BROKER_BROWSER_TWO_LABEL: 'first desk', BROKER_BROWSER_ONE_LABEL: 'First Desk' },
    { BROKER_DEFAULT_BROWSER: 'nobody' },
  ];
  for (const bad of refused) {
    refusalFrom({ ...TWO, ...bad });
  }
});
