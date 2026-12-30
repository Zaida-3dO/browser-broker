import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  checkAbandonedSignIn,
  checkAttachedBinary,
  checkAttachedConnectivity,
  checkAttachedExtensionId,
  checkAttachedToken,
  checkAutomation,
  checkCaptureSurface,
  checkDiscoveryRecord,
  checkKeeperTab,
  checkRootWritable,
  checkSchemaVersion,
  checkStoreLocation,
  checkStorePresent,
  checkTabBudget,
  DOCTOR_EXIT,
  exitCodeFor,
  type GroupedCheck,
  checkStrandedTabs,
} from '../../src/doctor/checks.ts';
import { EXPECTED_VERSION } from '../../src/store/schema/steps.ts';
import { checksReporting, localDrivePath, sharePath } from '../helpers/paths.ts';
import { makeTempStore } from '../helpers/temp-store.ts';

/**
 * `broker doctor`'s preconditions (`MILESTONES.md` #71, `SCHEMA.md` §5.5).
 *
 * Every check here is a pure function of what it was told, so each one is
 * exercised against **both** its passing and its failing input. §5.5's whole
 * claim is that this command is more informative than a health verdict
 * because it names the precondition that failed — a check only ever proven to
 * pass names nothing.
 */

describe('the store’s location', () => {
  it('passes a local path', () => {
    const local = localDrivePath('C', 'somewhere', 'broker.db');
    const check = checkStoreLocation(
      {
        databasePath: local,
        configuredDatabasePath: local,
        artifactsRoot: local,
        profileRoot: local,
        // No upload root: the verb is off, which is what an installation that
        // has configured nothing has. Nothing here uploads anything.
        uploadRoot: undefined,
        // The declared defaults (SCHEMA 6.2). These checks are about path
        // resolution; the numbers are here to complete the shape.
        tabBudget: 15,
        leaseSeconds: 600,
        queueSeconds: 600,
        launchReadinessTimeoutSeconds: 30,
        downloadMaxBytes: 8388608,
        regularBrowsers: ['regular'],
        privateBrowsers: ['private'],
        attachedBrowsers: [],
        attachedProfiles: new Map(),
        attachedTabs: 3,
        attachedExtensionId: undefined,
        attachedToken: undefined,
        attachedActSites: [],
        ownerGrantSecret: undefined,
        // Not a fixture about BROKER_BROWSER_<NAME>_PATH: no browser here is
        // pointed at a binary of its own, and an empty map is exactly what a
        // default installation has.
        browserPaths: new Map(),
      },
      checksReporting({}),
    );
    assert.equal(check.status, 'ok');
  });

  it('fails a network share, and reports rather than throwing', () => {
    // §1.0 refuses this at startup. The doctor's contract is to *report* it,
    // so a person can find out what state the installation is in without
    // running the thing that refuses.
    //
    // Breaks if the check stops calling the real refusal, or if it lets the
    // refusal escape instead of turning it into a line.
    const share = sharePath('fileserver', 'store', 'broker.db');
    const check = checkStoreLocation(
      {
        databasePath: share,
        configuredDatabasePath: share,
        artifactsRoot: share,
        profileRoot: share,
        // No upload root: the verb is off, which is what an installation that
        // has configured nothing has. Nothing here uploads anything.
        uploadRoot: undefined,
        // The declared defaults (SCHEMA 6.2). These checks are about path
        // resolution; the numbers are here to complete the shape.
        tabBudget: 15,
        leaseSeconds: 600,
        queueSeconds: 600,
        launchReadinessTimeoutSeconds: 30,
        downloadMaxBytes: 8388608,
        regularBrowsers: ['regular'],
        privateBrowsers: ['private'],
        attachedBrowsers: [],
        attachedProfiles: new Map(),
        attachedTabs: 3,
        attachedExtensionId: undefined,
        attachedToken: undefined,
        attachedActSites: [],
        ownerGrantSecret: undefined,
        // Not a fixture about BROKER_BROWSER_<NAME>_PATH: no browser here is
        // pointed at a binary of its own, and an empty map is exactly what a
        // default installation has.
        browserPaths: new Map(),
      },
      checksReporting({}),
    );

    assert.equal(check.status, 'failed');
    assert.equal(check.id, 'store.not_on_network_filesystem');
    assert.ok(check.remedy !== undefined, 'a failing check owes a remedy');
  });

  it('fails a local-looking path that resolves onto a share', () => {
    // The mapped-drive case, which is why one check is not enough. A doctor
    // that only tested the written form would pass this and the service would
    // then refuse to start.
    const mapped = localDrivePath('Z', 'store', 'broker.db');
    const check = checkStoreLocation(
      {
        databasePath: mapped,
        configuredDatabasePath: mapped,
        artifactsRoot: mapped,
        profileRoot: mapped,
        // No upload root: the verb is off, which is what an installation that
        // has configured nothing has. Nothing here uploads anything.
        uploadRoot: undefined,
        // The declared defaults (SCHEMA 6.2). These checks are about path
        // resolution; the numbers are here to complete the shape.
        tabBudget: 15,
        leaseSeconds: 600,
        queueSeconds: 600,
        launchReadinessTimeoutSeconds: 30,
        downloadMaxBytes: 8388608,
        regularBrowsers: ['regular'],
        privateBrowsers: ['private'],
        attachedBrowsers: [],
        attachedProfiles: new Map(),
        attachedTabs: 3,
        attachedExtensionId: undefined,
        attachedToken: undefined,
        attachedActSites: [],
        ownerGrantSecret: undefined,
        // Not a fixture about BROKER_BROWSER_<NAME>_PATH: no browser here is
        // pointed at a binary of its own, and an empty map is exactly what a
        // default installation has.
        browserPaths: new Map(),
      },
      checksReporting({
        mappings: { [mapped]: sharePath('fileserver', 'store', 'broker.db') },
      }),
    );

    assert.equal(check.status, 'failed');
  });

  it('does not echo the path back into the report', () => {
    // The report is a thing people paste into messages. §4.1a's reasoning
    // about the document applies to a terminal transcript too.
    const share = sharePath('fileserver', 'store', 'broker.db');
    const check = checkStoreLocation(
      {
        databasePath: share,
        configuredDatabasePath: share,
        artifactsRoot: share,
        profileRoot: share,
        // No upload root: the verb is off, which is what an installation that
        // has configured nothing has. Nothing here uploads anything.
        uploadRoot: undefined,
        // The declared defaults (SCHEMA 6.2). These checks are about path
        // resolution; the numbers are here to complete the shape.
        tabBudget: 15,
        leaseSeconds: 600,
        queueSeconds: 600,
        launchReadinessTimeoutSeconds: 30,
        downloadMaxBytes: 8388608,
        regularBrowsers: ['regular'],
        privateBrowsers: ['private'],
        attachedBrowsers: [],
        attachedProfiles: new Map(),
        attachedTabs: 3,
        attachedExtensionId: undefined,
        attachedToken: undefined,
        attachedActSites: [],
        ownerGrantSecret: undefined,
        // Not a fixture about BROKER_BROWSER_<NAME>_PATH: no browser here is
        // pointed at a binary of its own, and an empty map is exactly what a
        // default installation has.
        browserPaths: new Map(),
      },
      checksReporting({}),
    );

    assert.ok(!check.detail.includes('fileserver'));
  });
});

describe('the store file', () => {
  it('reports a store that does not exist as unevaluable, not as broken', () => {
    // A fresh install has no store. Failing here would make every new
    // installation look faulty, and the person acting on it would go looking
    // for a fault that is not there.
    const temp = makeTempStore();
    try {
      const check = checkStorePresent(temp.environment);
      assert.equal(check.status, 'unknown');
    } finally {
      temp.remove();
    }
  });

  it('reports a present, readable store as ok', () => {
    const temp = makeTempStore();
    try {
      fs.mkdirSync(path.dirname(temp.environment.databasePath), { recursive: true });
      fs.writeFileSync(temp.environment.databasePath, '');
      const check = checkStorePresent(temp.environment);
      assert.equal(check.status, 'ok');
    } finally {
      temp.remove();
    }
  });
});

describe('the schema version', () => {
  it('passes when the store is at the version this build expects', () => {
    assert.equal(checkSchemaVersion(EXPECTED_VERSION).status, 'ok');
  });

  it('fails when the store is behind, and points at a spawn rather than stepping', () => {
    // The doctor reports and changes nothing. A doctor that stepped would
    // make the store's version depend on having been asked about it.
    const check = checkSchemaVersion(EXPECTED_VERSION - 1);
    assert.equal(check.status, 'failed');
    assert.match(check.remedy ?? '', /reports and does not step/);
  });

  it('fails differently when the store is ahead of the build', () => {
    // The dangerous direction: the running code does not know what the newer
    // schema means. A check that reported both directions identically would
    // send somebody to the wrong remedy.
    const check = checkSchemaVersion(EXPECTED_VERSION + 1);
    assert.equal(check.status, 'failed');
    assert.match(check.detail, /written by a newer build/);
    assert.match(check.remedy ?? '', /newer build/);
  });

  it('reports no store as unevaluable', () => {
    assert.equal(checkSchemaVersion(null).status, 'unknown');
  });
});

describe('the roots', () => {
  it('proves a root is writable by writing, and removes what it wrote', () => {
    // `fs.access` consults permission bits a filesystem, a mount or an
    // access-control list can override. The write is the only answer that is
    // not a guess.
    const temp = makeTempStore();
    try {
      fs.mkdirSync(temp.environment.artifactsRoot, { recursive: true });
      const before = fs.readdirSync(temp.environment.artifactsRoot);

      const check = checkRootWritable(
        'roots.artifacts_writable',
        'x',
        temp.environment.artifactsRoot,
      );

      assert.equal(check.status, 'ok');
      // The probe is gone. Breaks if the cleanup is removed.
      assert.deepEqual(fs.readdirSync(temp.environment.artifactsRoot), before);
    } finally {
      temp.remove();
    }
  });

  it('reports an absent root as unevaluable and does not create it', () => {
    // Creating it is the setup handshake's job. A doctor that created what it
    // was asked to check would report on a state it had just produced.
    const temp = makeTempStore();
    try {
      const check = checkRootWritable(
        'roots.artifacts_writable',
        'x',
        temp.environment.artifactsRoot,
      );

      assert.equal(check.status, 'unknown');
      assert.equal(fs.existsSync(temp.environment.artifactsRoot), false);
    } finally {
      temp.remove();
    }
  });
});

describe('a browser’s discovery record', () => {
  it('reports no record as unevaluable — nothing has been launched', () => {
    const check = checkDiscoveryRecord('regular', { recorded: false });
    assert.equal(check.status, 'unknown');
  });

  it('fails a record whose endpoint does not answer', () => {
    // §1.2c, verified: "the file was still there, still readable and still
    // naming a port, while the endpoint behind it was dead". A file is not a
    // process.
    const check = checkDiscoveryRecord('regular', { recorded: true, answered: false });
    assert.equal(check.status, 'failed');
    assert.match(check.detail, /did not answer/);
  });

  it('fails a record whose endpoint answers as a different browser', () => {
    // The identity half, and the reason it exists: ports are reused, so a
    // check comparing only the number "will connect to it and report
    // success". This is the case a port-only check passes.
    //
    // Breaks if the uuid comparison is deleted — the check would return ok.
    const check = checkDiscoveryRecord('regular', {
      recorded: true,
      answered: true,
      expectedUuid: 'uuid-recorded',
      reportedUuid: 'uuid-of-something-else',
    });

    assert.equal(check.status, 'failed');
    assert.match(check.detail, /port has been reused/);
  });

  it('fails a record that answers but cannot be identified at all', () => {
    // Answering is not enough. "Attaching to a stranger is worse than failing
    // to attach, because it succeeds."
    const check = checkDiscoveryRecord('regular', { recorded: true, answered: true });
    assert.equal(check.status, 'failed');
  });

  it('passes only when both conditions hold', () => {
    const check = checkDiscoveryRecord('regular', {
      recorded: true,
      answered: true,
      expectedUuid: 'uuid-a',
      reportedUuid: 'uuid-a',
    });
    assert.equal(check.status, 'ok');
  });
});

describe('the keeper tab', () => {
  it('fails when a reachable browser has none', () => {
    // §3.15: without it "the last caller to release its lease destroys the
    // shared authenticated session by doing the single most ordinary thing a
    // caller ever does".
    const check = checkKeeperTab('regular', false);
    assert.equal(check.status, 'failed');
    assert.match(check.remedy ?? '', /does not create one/);
  });

  it('passes when it is there', () => {
    assert.equal(checkKeeperTab('regular', true).status, 'ok');
  });

  it('reports an unreachable browser as unevaluable', () => {
    assert.equal(checkKeeperTab('regular', undefined).status, 'unknown');
  });
});

describe('the tab budget', () => {
  it('fails when the store and this process disagree, naming both numbers', () => {
    // §1.10: each process is internally consistent and "the ceiling silently
    // stops being a ceiling. Nothing reports this." This check is the
    // reporting.
    //
    // Breaks if the comparison is removed or inverted.
    const check = checkTabBudget(15, 30);

    assert.equal(check.status, 'failed');
    assert.match(check.detail, /15/);
    assert.match(check.detail, /30/);
  });

  it('does not adopt either value', () => {
    // "It does not adopt the stored value... It does not overwrite the stored
    // value either." A remedy that told somebody the service would sort it
    // out would be describing a different design.
    const check = checkTabBudget(15, 30);
    assert.match(check.remedy ?? '', /neither value is adopted/i);
  });

  it('passes when they agree', () => {
    assert.equal(checkTabBudget(15, 15).status, 'ok');
  });

  it('reports an unrecorded budget as unevaluable', () => {
    assert.equal(checkTabBudget(null, 15).status, 'unknown');
  });
});

describe('the automation-tool check', () => {
  // `present` follows the same `boolean | undefined` convention as
  // `checkKeeperTab`'s `present` argument: `undefined` and `false` are
  // different answers, not two spellings of the same one.

  it('says the check is unevaluable when nobody supplied a probe, rather than inventing a pass', () => {
    // A check that always passes is worse than one saying it has nothing to
    // check: the first is a no-op with a green tick beside it.
    const check = checkAutomation({ present: undefined });
    assert.equal(check.status, 'unknown');
  });

  it('FAILS when a probe actually looked and found nothing — this is what makes exit code 11 reachable', () => {
    // Breaks if `present: false` is folded back into the `unknown` branch:
    // a probe that genuinely could not find the automation tool would then
    // report the same benign `[--]` as a probe never having been asked, and
    // exit code 11 would stay unreachable exactly as it was before this was
    // wired in.
    const check = checkAutomation({ present: false, detail: 'no browser binary at that path' });
    assert.equal(check.status, 'failed');
    assert.match(check.detail, /no browser binary at that path/);
    assert.ok(check.remedy, 'a failing check must say what to do about it');
  });

  it('the failure remedy is a runnable, versioned install command when the probe resolved a version', () => {
    // The defect this guards: the remedy used to point back at "the
    // README's install section" — the same unpinned command whose failure
    // produced this very report, closing a loop with no exit. A remedy is
    // supposed to be something a reader can paste into a shell, not a
    // pointer to prose.
    const check = checkAutomation({
      present: false,
      version: '1.62.1',
      detail: 'no browser binary at that path',
    });
    assert.match(
      check.remedy ?? '',
      /npx -p playwright-core@1\.62\.1 playwright-core install chromium/,
    );
    // And it must not still be sending the reader back to the README.
    assert.doesNotMatch(check.remedy ?? '', /README/i);
  });

  it('the failure remedy says the version could not be resolved rather than emitting a broken command', () => {
    // `probe.version` is not always set — `resolvePlaywrightCoreVersion` can
    // fail to resolve the library's own package.json (see its own header).
    // Emitting `playwright-core@undefined` would be a command a reader
    // could paste and would then fail confusingly, which is worse than
    // saying plainly that this process could not fill it in.
    const check = checkAutomation({ present: false, detail: 'no browser binary at that path' });
    assert.doesNotMatch(check.remedy ?? '', /undefined/);
    assert.match(check.remedy ?? '', /package\.json/);
  });

  it('passes once an automation tool is reported present', () => {
    const check = checkAutomation({ present: true, version: '1.2.3' });
    assert.equal(check.status, 'ok');
    assert.match(check.detail, /1\.2\.3/);
  });
});

describe('the checks that have nothing to check yet', () => {
  it('says the capture surface is unevaluable rather than inventing a pass', () => {
    assert.equal(checkCaptureSurface(undefined).status, 'unknown');
  });
});

describe('the exit code', () => {
  function check(group: GroupedCheck['group'], status: GroupedCheck['status']): GroupedCheck {
    return { group, id: `${group}.x`, title: 'x', status, detail: 'x' };
  }

  it('is zero when everything passes', () => {
    assert.equal(exitCodeFor([check('store', 'ok'), check('budget', 'ok')]), DOCTOR_EXIT.ok);
  });

  it('is zero when a check could not be evaluated', () => {
    // An unknown is not a failure. A readiness check that refused a fresh
    // install would be unusable on the machine it is most needed on.
    assert.equal(exitCodeFor([check('browsers', 'unknown')]), DOCTOR_EXIT.ok);
  });

  it('is distinct per failing precondition group', () => {
    // §5.5: "exiting with a distinct code on any failure", so a caller can
    // branch on what is wrong. Each is named individually rather than
    // iterated, so removing one is caught.
    assert.equal(exitCodeFor([check('store', 'failed')]), DOCTOR_EXIT.store);
    assert.equal(exitCodeFor([check('automation', 'failed')]), DOCTOR_EXIT.automation);
    assert.equal(exitCodeFor([check('roots', 'failed')]), DOCTOR_EXIT.roots);
    assert.equal(exitCodeFor([check('browsers', 'failed')]), DOCTOR_EXIT.browsers);
    assert.equal(exitCodeFor([check('capture', 'failed')]), DOCTOR_EXIT.capture);
    assert.equal(exitCodeFor([check('keeper', 'failed')]), DOCTOR_EXIT.keeper);
    assert.equal(exitCodeFor([check('budget', 'failed')]), DOCTOR_EXIT.budget);
  });

  it('no two groups share a code', () => {
    // A code that collided with another would tell a caller the wrong thing
    // was wrong, which is worse than a single verdict because it looks
    // specific.
    const codes = Object.values(DOCTOR_EXIT);
    assert.equal(new Set(codes).size, codes.length);
  });

  it('reports the lowest failing code, so it does not depend on check order', () => {
    const forwards = exitCodeFor([check('budget', 'failed'), check('store', 'failed')]);
    const backwards = exitCodeFor([check('store', 'failed'), check('budget', 'failed')]);
    assert.equal(forwards, backwards);
    assert.equal(forwards, DOCTOR_EXIT.store);
  });

  it('is never zero when something failed', () => {
    // The property a readiness check depends on. Breaks if a failing status
    // stops contributing.
    for (const group of [
      'store',
      'automation',
      'roots',
      'browsers',
      'capture',
      'keeper',
      'budget',
    ] as const) {
      assert.notEqual(exitCodeFor([check(group, 'failed')]), 0);
    }
  });
});

describe('the abandoned sign-in check', () => {
  /**
   * **The abandoned-sign-in check** — the one thing on this report that can be
   * actively refusing every caller at the moment it is run.
   *
   * Its neighbour never fails by design; this one has to, and the distinction is
   * what the first two tests pin down. A check that reported a stranded browser
   * as `unknown` would leave `broker doctor` exiting zero on an installation that
   * refuses every caller — which is exactly the state this whole mechanism exists
   * to make visible.
   */
  it('a sign-in whose process is gone FAILS the report, and says what to do', () => {
    const check = checkAbandonedSignIn('regular', { kind: 'owner-gone', pid: 4242 });

    assert.equal(check.status, 'failed', 'a stranded browser is a fault, not an unknown');
    assert.match(check.detail, /4242/, 'the dead process should be named');
    assert.ok(check.remedy !== undefined, 'a failure owes a remedy');
    assert.match(check.remedy, /broker login/, 'and the remedy is the command that reclaims it');
  });

  it('a stranded sign-in changes the EXIT CODE, so a script can see it', () => {
    // The report is what a person reads; the exit code is what a readiness check
    // branches on. Asserting only the former would let the command report a fault
    // and still exit zero.
    const failing = exitCodeFor([checkAbandonedSignIn('regular', { kind: 'owner-gone', pid: 1 })]);
    assert.equal(failing, DOCTOR_EXIT.session);
    assert.notEqual(failing, DOCTOR_EXIT.ok, 'a stranded browser must not exit zero');
  });

  it('a sign-in in progress is reported as OK rather than as a fault', () => {
    // Somebody signing in right now is the command working. Failing here would
    // make `doctor` report a fault every time a person used `broker login`.
    const check = checkAbandonedSignIn('regular', { kind: 'owner-running', pid: 4242 });
    assert.equal(check.status, 'ok');
    assert.equal(exitCodeFor([check]), DOCTOR_EXIT.ok);
  });

  it('an unrecorded owner is UNKNOWN, so a store without the column is not reported as broken', () => {
    const check = checkAbandonedSignIn('regular', { kind: 'owner-unknown' });
    assert.equal(check.status, 'unknown', 'a missing record is not evidence of a fault');
    assert.equal(exitCodeFor([check]), DOCTOR_EXIT.ok, 'and it must not fail the command');
  });

  it('a browser that is not signing in reports OK', () => {
    const check = checkAbandonedSignIn('regular', { kind: 'not-signing-in' });
    assert.equal(check.status, 'ok');
  });
});

describe('checkStrandedTabs', () => {
  it('FAILS THE REPORT — the condition that exited 0 while eight pages leaked', () => {
    // `broker doctor` reported exit code 0 against a store holding 22 tabs
    // waiting on a close nobody was coming to answer, while eight real pages
    // sat open on the operator's browser owned by no lease. The only reason
    // anybody noticed was a person looking at his own browser and thinking
    // there were too many tabs. A report that is clean while that is true is
    // not reporting.
    const result = checkStrandedTabs([{ browserId: 'regular', stranded: 22 }], 600);

    assert.equal(result.status, 'failed');
    assert.match(result.detail, /22 tab/u);
    // A failure owes a remedy: a check that says something is wrong and not
    // what to do about it has moved the work rather than done it.
    assert.ok(result.remedy !== undefined, 'a failure with no remedy');
    assert.match(result.remedy, /reconcile/u);
  });

  it('reports no stranded tab as ok, never as unknown', () => {
    // The negative control. `unknown` would be the wrong answer: nothing was
    // unexaminable here — the count was taken, and it was zero.
    const result = checkStrandedTabs([], 600);

    assert.equal(result.status, 'ok');
    assert.equal(result.remedy, undefined, 'a passing check owes no remedy');
  });

  it('SPLITS THE COUNT PER BROWSER — the total that read as reconcile not working', () => {
    // The reporting failure this breakdown exists for. An operator ran
    // `reconcile regular`, cleared 16, ran `doctor` and still saw a FAIL — and
    // reasonably concluded reconcile had not worked. The remaining 13 were all
    // on `private`, and the run had done exactly what it said. A total cannot
    // say which browsers still need the remedy, so the count is broken down
    // and the remedy names the browsers it applies to.
    const result = checkStrandedTabs(
      [
        { browserId: 'regular', stranded: 16 },
        { browserId: 'private', stranded: 13 },
      ],
      600,
    );

    assert.equal(result.status, 'failed');
    // The detail carries both the whole and the parts: the total says how
    // much work there is, the breakdown says where it is.
    assert.match(result.detail, /29 tab/u);
    // Each browser is named with its own share. This is the assertion a bare
    // total cannot satisfy.
    assert.match(result.detail, /16 on regular/u);
    assert.match(result.detail, /13 on private/u);

    assert.ok(result.remedy !== undefined, 'a failure with no remedy');
    // The remedy is runnable as typed, per browser, rather than the
    // unenumerable "each browser" — the browsers are a configured list and a
    // reader cannot expand "each" from the message alone.
    assert.match(result.remedy, /broker reconcile regular/u);
    assert.match(result.remedy, /broker reconcile private/u);
  });

  it('names only the browsers carrying a backlog, not every configured one', () => {
    // A zero row is not a finding. Listing every configured browser on a run
    // where one has a backlog would bury the single line that matters, and
    // would tell an operator to reconcile a browser with nothing to clear.
    const result = checkStrandedTabs([{ browserId: 'private', stranded: 4 }], 600);

    assert.equal(result.status, 'failed');
    assert.match(result.detail, /4 on private/u);
    assert.doesNotMatch(result.detail, /regular/u);
    assert.ok(result.remedy !== undefined, 'a failure with no remedy');
    assert.doesNotMatch(result.remedy, /reconcile regular/u);
  });

  it('KEEPS EXIT 10 for rows a browser was asked about and refused to close', () => {
    // The original incident, and the population the confident wording is
    // correct for. `close_failed = 1` is a browser's own answer that the page
    // is still there, so "a page is probably still open" is a claim the
    // evidence supports and the health gate should go red on it.
    const result = checkStrandedTabs(
      [{ browserId: 'regular', stranded: 5, closeFailed: 5, neverAttempted: 0 }],
      600,
    );

    assert.equal(result.status, 'failed');
    assert.match(result.detail, /5 tab/u);
    assert.match(result.detail, /probably still open/u);
    // The whole point of keeping this population at `failed`: the store group
    // maps to exit 10, and a gate keyed on it must still fire.
    assert.equal(exitCodeFor([result]), 10);
  });

  it('DOES NOT ESCALATE records nobody ever asked about — the permanent red floor', () => {
    // The defect. `browser_claim` and `browser_doctor` reported eleven
    // stranded tabs on a browser holding one, unchanged across two days and
    // multiple sessions. Every one had `close_attempts = 0`: nothing had ever
    // asked a browser about them, so nothing established a page was there.
    // Reporting that as `failed` held every health gate keyed on this check
    // permanently red and sent operators hunting pages that did not exist.
    const result = checkStrandedTabs(
      [{ browserId: 'regular', stranded: 11, closeFailed: 0, neverAttempted: 11 }],
      600,
    );

    assert.equal(result.status, 'unknown');
    // `unknown` contributes to no failure code — that is what ends the floor.
    assert.notEqual(exitCodeFor([result]), 10);
    assert.equal(exitCodeFor([result]), 0);
    // The prose speaks of records, not pages, because that is all that is
    // known. A sentence claiming an open page here would be unsupported.
    assert.match(result.detail, /records, not pages/u);
    assert.doesNotMatch(result.detail, /probably still open/u);
    // Still remedied: `unknown` is not `ok`, and there is something to do.
    assert.ok(result.remedy !== undefined, 'an unsettled backlog with no remedy');
  });

  it('NAMES BOTH POPULATIONS SEPARATELY when a store holds each, and failed wins', () => {
    // A mixed store must not round either way. Folding the never-asked rows
    // into the total overstates what is known; dropping them from the message
    // hides a real backlog. Both are counted, separately, and the population
    // with evidence behind it decides the severity.
    const result = checkStrandedTabs(
      [{ browserId: 'regular', stranded: 14, closeFailed: 3, neverAttempted: 11 }],
      600,
    );

    assert.equal(result.status, 'failed', 'evidence of an open page must win the severity');
    assert.equal(exitCodeFor([result]), 10);
    // The escalating count is the asked-and-refused one, NOT the total — a
    // headline of 14 probably-open pages is the overstatement being removed.
    assert.match(result.detail, /3 tab\(s\) were asked to close and did not/u);
    assert.doesNotMatch(result.detail, /14 tab\(s\) were asked/u);
    // And the other population is still reported, in its own sentence.
    assert.match(result.detail, /further 11 tab/u);
    assert.match(result.detail, /never answered/u);
  });

  it('DOES NOT ESCALATE a row that was asked about but carries no refusal', () => {
    // The third population, and the reason `closeFailed` is read from its own
    // column rather than derived as `stranded - neverAttempted`. A row that
    // was asked and refused stays at `closing` with `close_failed = 1`, so it
    // remains eligible to be asked again — `close_attempts >= 1` with
    // `close_failed = 0` is reachable, and it is neither population.
    //
    // Subtraction would file all four of these under "a page is probably
    // still open", reintroducing by arithmetic the exact overstatement this
    // split removes. This fixture is the one that tells the two
    // implementations apart: by subtraction `closeFailed` is 4 and the status
    // is `failed`; read from the column it is 0 and the status is `unknown`.
    const result = checkStrandedTabs(
      [{ browserId: 'regular', stranded: 4, closeFailed: 0, neverAttempted: 0 }],
      600,
    );

    assert.equal(result.status, 'unknown');
    assert.equal(exitCodeFor([result]), 0);
    // The total is still reported in full — a row belonging to neither
    // population is counted, not dropped.
    assert.match(result.detail, /4 tab/u);
  });

  it('reports a detail whose parts add up to its own total', () => {
    // A detail that says "14 stranded" and then accounts for 3 sends a reader
    // looking for a bug in the instrument rather than at the finding. With a
    // third population present, the escalating count and the unestablished
    // count must still sum to the total.
    const result = checkStrandedTabs(
      [{ browserId: 'regular', stranded: 10, closeFailed: 2, neverAttempted: 5 }],
      600,
    );

    assert.equal(result.status, 'failed');
    // 2 asked-and-refused, and the remaining 8 unestablished — NOT 5, which
    // is what reporting `neverAttempted` alone would print, losing 3 rows.
    assert.match(result.detail, /2 tab\(s\) were asked to close and did not/u);
    assert.match(result.detail, /further 8 tab/u);
    assert.doesNotMatch(result.detail, /further 5 tab/u);
  });

  it('treats a breakdown carrying no provenance counts as the failed population', () => {
    // Backward compatibility, stated as behaviour rather than left to be
    // discovered. A caller that predates the split reports neither count; the
    // honest default is the historical reading, which errs toward the rows
    // being looked at rather than silently downgrading a real incident.
    const result = checkStrandedTabs([{ browserId: 'regular', stranded: 22 }], 600);

    assert.equal(result.status, 'failed');
    assert.equal(exitCodeFor([result]), 10);
    assert.match(result.detail, /22 tab/u);
  });
});

// ── The attached group: configuration answers, never connection answers ────
//
// The shared property of everything below, asserted wherever it applies:
// these checks **open nothing and reach nobody**. Their whole input is
// environment values, one optional path, and one exists-flag — so a passing
// attached report is a statement about configuration, and the person's
// browser is nowhere in the data flow. The refusal-shaped half of the rule
// is also pinned: an attached failure exits 18, and an extension that may
// or may not be connected exits nothing, because the doctor cannot know and
// says so rather than guessing.

describe('the attached browser’s configuration', () => {
  const OFF: readonly string[] = [];
  const ON: readonly string[] = ['desk'];

  it('says the extension id is not needed when no attached browser is configured', () => {
    const check = checkAttachedExtensionId(OFF, undefined);
    assert.equal(check.status, 'ok');
    assert.equal(check.group, 'attached');
    assert.match(check.detail, /capability is off/u);
  });

  it('passes when the capability is on and an extension id is set, without echoing the id', () => {
    const check = checkAttachedExtensionId(ON, 'abcdefghijklmnopabcdefghijklmnop');
    assert.equal(check.status, 'ok');
    // The report is a thing people paste into messages; an extension id
    // identifies what is installed on a real machine.
    assert.ok(
      !check.detail.includes('abcdefghijklmnop'),
      'the configured id must not be echoed into the report line',
    );
  });

  it('fails a configured attached browser with no extension to route to, and names the variable', () => {
    const check = checkAttachedExtensionId(ON, undefined);
    assert.equal(check.status, 'failed');
    assert.match(check.remedy ?? '', /BROKER_ATTACHED_EXTENSION_ID/u);
    assert.match(check.detail, /desk/u, 'the browser named in the failure is the configured one');
    assert.equal(exitCodeFor([check]), DOCTOR_EXIT.attached);
    assert.equal(DOCTOR_EXIT.attached, 18);
  });

  it('reports a set connect token as set, and never its value', () => {
    const check = checkAttachedToken(ON, () => 'a-token-value');
    assert.equal(check.status, 'ok');
    assert.ok(
      !check.detail.includes('a-token-value'),
      'the token is a credential, not a report field',
    );
    assert.equal(check.remedy, undefined, 'ok carries no remedy, and a token in use needs none');
  });

  for (const state of [
    { label: 'set', token: 'a-token-value' as string | undefined },
    { label: 'unset', token: undefined },
  ]) {
    it(`says what the ${state.label} token does and does not guard, naming the door that actually decides`, () => {
      // A report that overstates a guard is worse than no report,
      // because the operator stops checking the door that is real — so
      // this row must never say the relay checks the token at the door:
      // it does not. Both states must name the real door and disclaim
      // the token at it.
      const check = checkAttachedToken(ON, () => state.token);
      assert.match(check.detail, /Host/u, 'the row must name the admission that is real');
      assert.match(check.detail, /Origin/u);
      assert.match(check.detail, /never checks the token|token is never checked/u);
      assert.doesNotMatch(check.detail, /relay checks it/u);
    });
  }

  it('reports an unset token as a choice, not a fault', () => {
    const check = checkAttachedToken(ON, () => undefined);
    assert.equal(check.status, 'ok');
    assert.match(check.detail, /configuration choice/u);
    assert.match(check.detail, /approval page/u, 'what unset changes, in the row itself');
    assert.equal(exitCodeFor([check]), DOCTOR_EXIT.ok, 'no token is not a failure');
  });

  it('reports the token row as answering off when the capability is off', () => {
    const check = checkAttachedToken(OFF, () => undefined);
    assert.equal(check.status, 'ok');
    assert.match(check.detail, /capability is off/u);
  });

  it('calls a missing binary path unknown and names the variable it wants', () => {
    const check = checkAttachedBinary('desk', undefined, undefined);
    assert.equal(check.status, 'unknown');
    assert.match(check.detail, /BROKER_BROWSER_DESK_PATH/u);
    assert.equal(check.remedy, undefined, 'an unevaluated row does not get to prescribe');
  });

  it('passes a configured binary that exists, without echoing the path', () => {
    const pathValue = localDrivePath('C', 'attach', 'browser-exe');
    const check = checkAttachedBinary('desk', pathValue, true);
    assert.equal(check.status, 'ok');
    assert.ok(
      !check.detail.includes(pathValue),
      'a path on a real machine stays out of the report',
    );
  });

  it('fails a configured binary that is not a file, and the failure exits 18', () => {
    const check = checkAttachedBinary('desk', localDrivePath('C', 'attach', 'gone-exe'), false);
    assert.equal(check.status, 'failed');
    assert.match(check.remedy ?? '', /BROKER_BROWSER_DESK_PATH/u);
    assert.equal(exitCodeFor([check]), 18);
  });

  it('treats an unchecked path as unasked rather than as absent', () => {
    // The `boolean | undefined` convention this file's other checks share:
    // nobody looked is not looked-and-missed, and only the second may fail.
    const check = checkAttachedBinary(
      'desk',
      localDrivePath('C', 'attach', 'unexamined-exe'),
      undefined,
    );
    assert.equal(check.status, 'unknown');
    assert.equal(exitCodeFor([check]), DOCTOR_EXIT.ok);
  });

  it('declines the connectivity question on its own row, always unknown, with the reason', () => {
    const check = checkAttachedConnectivity('desk');
    assert.equal(check.status, 'unknown');
    assert.equal(check.group, 'attached');
    assert.match(check.detail, /protocol version/u);
    assert.match(
      check.detail,
      /attached\.not_connected/u,
      'the row says where the real answer lives',
    );
    assert.equal(check.remedy, undefined, 'a declined question carries no prescription');
    assert.equal(exitCodeFor([check]), DOCTOR_EXIT.ok);
    // The same check, twice: it answers the same way every time, because
    // nothing it could learn without connecting can vary.
    assert.deepEqual(checkAttachedConnectivity('desk'), check);
  });
});
