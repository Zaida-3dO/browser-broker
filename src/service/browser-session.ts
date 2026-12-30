import path from 'node:path';

import { profileDirectory } from '../browser/discovery.ts';
import {
  decideAdoption,
  recordLaunched,
  recordLaunchFailed,
  type AdoptionDecision,
} from '../browser/adoption.ts';
import { openAttachedSession, type AttachedSessionOptions } from '../browser/attached.ts';
import type { BrowserDriver, BrowserId, BrowserSession } from '../browser/driver.ts';
import { browserIsRunning, kindOfConfigured, modeFor, RealBrowserDriver } from '../browser/real.ts';
import type { ArtifactStore } from '../artifacts/store.ts';
import { actSiteSourceOf } from '../config/act-sites.ts';
import { attachedTokenFor } from '../config/attached-token.ts';
import type { Environment } from '../config/environment.ts';
import { StartupRefusal } from '../errors.ts';
import type { StoreHandle } from '../store/open.ts';
import type { BrowserLiveness } from './operations/status.ts';

/**
 * **How a shipped binary gets a browser.** The join between the adoption
 * arbitration and the driver that performs what it decides.
 *
 * ── Why this file exists, stated as the thing that was missing ───────────
 *
 * Every part of this was already built and tested. `decideAdoption` arbitrates
 * the launch race in the same transaction that arbitrates claims;
 * `RealBrowserDriver` attaches to a running browser or cold-starts a detached
 * one; `recordLaunched` and `recordLaunchFailed` close the `starting` window
 * either way. **Nothing in `src/` called any of them.** The adoption module
 * had tests and no production caller, so the store's `browsers` table
 * described a launch race that no shipped code ever ran.
 *
 * That is the gap this closes, and it is closed by *composing* those pieces
 * rather than by writing a second launch path beside them.
 *
 * ── Lazy, and that is load-bearing rather than an optimisation ───────────
 *
 * **Nothing here touches a browser until a page verb actually needs one.** A
 * spawn that acquired a browser eagerly would make every command that reaches
 * the service — `claim`, `status`, `release`, `feedback`, a refusal — depend
 * on a browser installation, and the two most common states of this service
 * are *no browser installed* and *no page driven yet*. It would also make the
 * continuous-integration `operations` job, which spawns the real executables
 * on a runner with no browser at all, depend on one.
 *
 * So {@link browserSessionProvider} returns a function, and the function is
 * what `operations/pages.ts` calls **inside an after-commit closure**. A
 * caller that only ever claims and releases never causes a launch.
 *
 * ── Memoised per process, because adoption is not idempotent ─────────────
 *
 * The six page verbs each resolve a session, and a session is a live
 * connection over the debugging protocol. Resolving one per call would open a
 * new connection per verb and run the adoption transaction per verb — and the
 * second of those is worse than wasteful: the race is decided in the store,
 * so a process that re-entered it would keep re-answering a question it had
 * already answered. One session per browser per process, held until the
 * process exits.
 *
 * The memo holds the **promise**, not the resolved session, so two verbs
 * racing in the same process await one acquisition rather than starting two.
 *
 * ── …but a memoised session is checked before it is handed back ──────────
 *
 * One session per process is right; *trusting* it for the life of the process
 * is not. A session is a connection, and a connection can end while the
 * browser it points at is still running — so a memo that is never revalidated
 * hands a dead connection to every page verb until the process exits.
 *
 * That is not hypothetical and it is why this check exists. It is the
 * difference between the two surfaces: the command line is one process per
 * command, so its memo cannot outlive the verb that created it and the state
 * is unreachable there. The tool surface serves a whole session from one
 * process, so it is the surface where a stale memo is not merely possible but
 * eventually certain — and a caller doing the obvious correct thing (release,
 * claim again, drive the page) got the same dead connection every time, with
 * no way back from that surface at all.
 *
 * So {@link BrowserSessions.session} asks {@link BrowserSession.isConnected}
 * before returning a settled entry and drops it if the answer is no. **This
 * is a different question from {@link BrowserSessions.liveness}**, which asks
 * the machine whether a browser is running: in the state above the browser is
 * running, so liveness says `live` and correctly evicts nothing. Both checks
 * are needed because a browser and a connection can each die without the
 * other.
 *
 * ── A failed acquisition is not cached ───────────────────────────────────
 *
 * If acquiring throws, the memo is cleared, so the next call tries again. The
 * alternative — caching the rejection — turns one transient failure (a browser
 * still finishing its start-up, a machine that was briefly out of memory) into
 * a process that can never drive a page again, and the process serves a whole
 * session.
 */

/**
 * How long a launch-race loser waits before giving up on the winner —
 * documented here, not consulted here.
 *
 * **Not read by `waitForWinner`.** `environment.launchReadinessTimeoutSeconds`
 * (`BROKER_LAUNCH_READINESS_TIMEOUT_SECONDS`, `src/config/environment.ts`) is
 * the number that actually governs a spawn — `environment` is a required
 * field on {@link BrowserSessionProviderOptions}, so every caller that builds
 * a provider supplies one. This constant has no production consumer; it is
 * kept as a doc anchor equal to that variable's default (30s) so the two
 * cannot silently drift apart, and a test may still use it as a readable
 * stand-in for "the default" without hardcoding `30_000` a second time.
 */
export const WAIT_TIMEOUT_MS = 30_000;

/** How often a launch-race loser re-asks whether the winner's browser is up. */
export const WAIT_POLL_INTERVAL_MS = 100;

/**
 * What a caller must supply to get browsers, beyond the store.
 *
 * The driver is a parameter rather than constructed here so a test can hand in
 * a fake and drive the whole adoption path with no browser installed. The
 * default is the real one.
 */
export interface BrowserSessionProviderOptions {
  readonly store: StoreHandle;
  readonly environment: Environment;
  /** Defaults to {@link RealBrowserDriver}. */
  readonly driver?: BrowserDriver;
  /**
   * How an **attached** browser gets its session (§13n) — injected on the
   * seam's own convention (`fetchImpl`/`spawnImpl`/`killImpl` in
   * `launch.ts`, `sleepImpl` below) so a test can watch the attached branch
   * without a person's browser, an extension, or a loopback listener.
   *
   * Defaults to {@link openAttachedSession}. The adoption path is not walked
   * for an attached browser at all: an attached browser is a person's own, there is
   * no launch race to arbitrate, no process to record, and no discovery
   * record to verify — `decideAdoption` over it would be this service
   * deciding the fate of a browser it does not own.
   */
  readonly attachedOpener?: (options: AttachedSessionOptions) => Promise<BrowserSession>;
  /**
   * Where `act` and `read` write the artefacts they hand back paths to.
   *
   * `real.ts` states the rule this satisfies: the driver *"refuses to choose a
   * location while still choosing a name"*, and the seam it leaves is closed
   * by **the wiring row handing over a directory the store decided**. This is
   * that row, so this is where the artifact store arrives, and the default —
   * a temporary directory of the driver's own — stops being what is used.
   *
   * ── What this does NOT achieve, said plainly ────────────────────────────
   *
   * The directory handed over is **not lease-scoped**, and it cannot be from
   * here. `ArtifactStore.directoryFor` is keyed by claim, whereas
   * `outputDirectory` is fixed when a session is constructed and **one session
   * serves every lease in this process** — so binding one lease's directory to
   * the session would file every later lease's artefacts under the first
   * lease's claim, which is worse than not scoping them at all.
   *
   * So what lands here is the `snapshots` tree under the artifact root, shared
   * across leases, and the files inside it are still named by `names.ts` and
   * still cannot climb out of the root. Per-lease scoping for `act` and `read`
   * needs the directory to arrive **per call** rather than per session, which
   * is a change to the driver seam and belongs to the row that makes those two
   * verbs report their paths to callers. Those paths are discarded before they
   * reach a surface, so no caller can observe where the files were filed.
   */
  readonly artifacts?: ArtifactStore;
  /** Injected so a test can observe the running check without a browser. */
  readonly isRunning?: typeof browserIsRunning;
  /**
   * Overrides `environment.launchReadinessTimeoutSeconds` (row #55). Mainly
   * for a test that wants a bound reached in a handful of milliseconds
   * rather than by setting an environment variable.
   */
  readonly waitTimeoutMs?: number;
  readonly waitPollIntervalMs?: number;
  /**
   * How the loser waits between polls. Injected — following the seam
   * convention `launch.ts` uses for `fetchImpl`/`spawnImpl`/`killImpl` — so a
   * test can drive the readiness bound to its ceiling without spending real
   * wall-clock time waiting for it. Defaults to an ordinary `setTimeout`.
   */
  readonly sleepImpl?: (ms: number) => Promise<void>;
  /**
   * The clock the wait deadline is measured against. Injected for the same
   * reason as {@link sleepImpl} — a deterministic clock lets a test assert
   * "refuses at the bound" without racing real elapsed time. Defaults to
   * `Date.now`.
   */
  readonly nowImpl?: () => number;
}

/** Resolve a session for one browser. Memoised; see the header. */
export type BrowserSessionProvider = (browser: BrowserId) => Promise<BrowserSession>;

/**
 * Build the provider a runtime hands to the page operations.
 *
 * Returns a `close` alongside it so the process that built it can let go of
 * whatever connections it opened. **Letting go is not closing the browser** —
 * `real.ts` measures that attaching and detaching are non-destructive, and the
 * browser is adopted rather than owned, so a process exiting must leave the
 * browser exactly where it found it.
 */
export interface BrowserSessions {
  readonly session: BrowserSessionProvider;
  /**
   * Whether one browser is actually running, right now.
   *
   * ── Why this is on the provider and not a second check somewhere ────────
   *
   * It is `browserIsRunning` — §1.2c's two checks, **liveness** (the endpoint
   * answers) and **identity** (the browser's own identifier matches, because
   * ports are reused) — over the profile directory this provider already
   * computes. `waitForWinner` states the rule it is following: *"A caller
   * that wrote a second check here would be trusting a claim by two different
   * routes that could disagree; there is one route."*
   *
   * It exists as a member because `status` needs the answer and has no
   * business reaching for a driver: a lease's honesty must not depend on
   * attaching to anything. **This never attaches, never launches and never
   * writes** — it reads the record off disk and asks the endpoint who it is.
   *
   * **It deliberately does not consult the memoised session.** That cache is
   * the second half of the measured defect: a settled session is handed back
   * for the life of the process without revalidation, so a browser that died
   * under it keeps being presented as a working connection. Asking the
   * operating system instead is the only way to get an answer the cache
   * cannot have poisoned.
   */
  readonly liveness: (browser: BrowserId) => Promise<BrowserLiveness>;
  /**
   * Whether this process holds a session for one browser.
   *
   * **Present so that letting go of a dead session is observable**, which it
   * otherwise is not: the memo is private, and the effect of dropping an entry
   * — that the next caller acquires afresh instead of reusing a connection to
   * a browser that has gone — is only visible from outside as a browser being
   * started, which is the operating system's work rather than this module's
   * and is slow and load-sensitive to wait for.
   *
   * It reports what is **held**, not what is running. A `false` here says this
   * process has no session in hand, and says nothing at all about whether a
   * browser exists — {@link BrowserSessions.liveness} is the question that
   * looks at the machine.
   */
  readonly holds: (browser: BrowserId) => boolean;
  /**
   * Detach from every session this process opened.
   *
   * Every failure is swallowed: this runs while a process is exiting, the
   * browser outlives it either way, and an error detaching cannot be acted on
   * by anybody.
   */
  readonly close: () => Promise<void>;
  /** Let go of one browser's connection; the next caller opens another. */
  readonly detach: (browser: BrowserId) => Promise<void>;
  /** Whether a connection is held that has not ended. */
  readonly live: (browser: BrowserId) => boolean;
}

export function browserSessionProvider(options: BrowserSessionProviderOptions): BrowserSessions {
  const driver =
    options.driver ??
    new RealBrowserDriver({
      // The installation's per-browser binary configuration
      // (`BROKER_BROWSER_<NAME>_PATH`). Every path in this map has already
      // been checked to exist — an unusable one refused the spawn back in
      // `config/environment.ts` — so what arrives here is either a binary or
      // nothing, and nothing means the bundled Chromium.
      executablePathFor: (browser) => options.environment.browserPaths.get(browser),
      // The driver adopts as well as launches, and an adopted session's
      // mode label decides the keeper rule (§3.15) — so the lists that say
      // which name is which kind travel to the driver too.
      configuredBrowsers: {
        regular: options.environment.regularBrowsers,
        private: options.environment.privateBrowsers,
      },
      ...(options.artifacts === undefined
        ? {}
        : // The driver names a file; the store decided the directory. See
          // `RealDriverOptions.outputDirectory` for why the split is the rule
          // rather than a preference, and {@link
          // BrowserSessionProviderOptions.artifacts} for why this is the
          // shared tree rather than one lease's.
          { outputDirectory: path.join(options.artifacts.root, 'snapshots') }),
    });

  const inFlight = new Map<BrowserId, Promise<BrowserSession>>();
  const settled = new Map<BrowserId, BrowserSession>();

  const session: BrowserSessionProvider = (browser) => {
    const existing = inFlight.get(browser);
    if (existing !== undefined) {
      // ── The memo is checked before it is trusted ──────────────────────
      //
      // **This is what stops a dead connection being handed out for the life
      // of a long-running process.** A settled session is a live connection
      // over the debugging protocol, and a connection can end while the
      // browser it points at carries on perfectly well — a browser restart, a
      // closed target, a dropped protocol socket. When that happens the
      // session object is still here, still resolved, and every page verb
      // performed over it fails with `Target page, context or browser has
      // been closed`.
      //
      // Nothing else in this file can catch that state, which is why it
      // survived a previous fix. The `.catch` below clears only a *rejected*
      // acquisition, and a session that resolved and later died never
      // rejects. {@link BrowserSessions.liveness} clears a dead entry, but it
      // asks the machine whether a browser is **running** — which in this
      // state is `true` — and it is reached only from `status`, never from a
      // page verb.
      //
      // ── Why it is safe to consult on the hot path ─────────────────────
      //
      // `isConnected` reads a flag the connection already maintains. It
      // performs no input/output and cannot throw, so this adds no round trip
      // to a call that is about to make several.
      //
      // ── Every session answers, because the member is required ─────────
      //
      // It was optional first, so that a source unable to observe its
      // connection could stay silent and be assumed usable. That let the one
      // production session omit it entirely while `tsc` stayed quiet, and
      // this guard then took the assume-usable branch on every real call —
      // shipping a fix that changed nothing. A source that cannot tell now
      // returns `true` explicitly instead, so the permissive answer is a
      // decision in the source rather than a hole in it.
      //
      // ── Only a settled session can be judged ──────────────────────────
      //
      // An entry still in flight has no session to ask yet, and it is
      // returned untouched: two verbs racing must await one acquisition
      // rather than starting two, which is the property the promise-valued
      // memo exists for. An acquisition in progress cannot be stale.
      const open = settled.get(browser);
      if (open === undefined || open.isConnected()) {
        return existing;
      }

      // ── Dropped, not detached, and nothing is launched here ───────────
      //
      // There is nothing to detach from: the connection is the thing that
      // ended. Dropping both entries sends this very call through `acquire`,
      // which makes its own observation and wins or loses the launch race in
      // the store like any other caller — the same recovery `liveness` takes,
      // for the same reason it takes it that way. **No browser is ended**
      // (`browser_scoped.never`, §7.3) and none is started from here: a
      // second process launching against one profile directory is the
      // measured silent-collision failure the race exists to prevent.
      //
      // **An attached session is the exception the sentence above does not
      // cover, and the exception is about the port, not the browser.** A
      // dead attached session still holds the relay's loopback listener
      // open, and §13n's rule is that the port exists only for the life of
      // an attached connection — dropping the memo while the listener keeps
      // accepting would keep the door open after the room was vacated.
      // `detach()` closes the bridge first (which stops the listener and
      // tells the extension the connection ended) and then the dead
      // connection; failures are swallowed because there is nobody to
      // report them to, and closing the port is the point.
      if (options.environment.attachedBrowsers.includes(browser)) {
        void open.detach().catch(() => undefined);
      }
      settled.delete(browser);
      inFlight.delete(browser);
    }

    const acquiring = acquire(driver, browser, options)
      .then((acquired) => {
        settled.set(browser, acquired);
        return acquired;
      })
      .catch((error: unknown) => {
        // Not cached. See the header: a cached rejection would end this
        // process's ability to drive a page for the rest of its life.
        inFlight.delete(browser);
        throw error;
      });

    inFlight.set(browser, acquiring);
    return acquiring;
  };

  const liveness = async (browser: BrowserId): Promise<BrowserLiveness> => {
    // **An attached browser answers `unknown`, and answering anything else
    // would be a lie about a browser this service does not own.** The probe
    // below reads a discovery record that only a browser *this service*
    // launches or adopts writes — an attached row carries no pid, no
    // endpoint and no profile directory by design (step twelve says so in
    // its own comment). And `gone` is the worst answer to guess: `status`
    // downgrades an active lease to expired on `gone`, which would end a
    // person's lease on the evidence of a probe that was never carried out.
    // Whether his browser and extension are up right now is a fact about
    // the bridge — `isConnected` on the held session, and the doctor's
    // configuration checks — and those are where that question is answered.
    if (options.environment.attachedBrowsers.includes(browser)) {
      return 'unknown';
    }

    const isRunning = options.isRunning ?? browserIsRunning;
    const profileDir = profileDirectory(options.environment.profileRoot, browser);
    try {
      const record = await isRunning(profileDir);
      // The same two-condition reading `acquire` applies to its own
      // observation: a record with no identifier failed the identity half,
      // and a record that failed either half is stale (§1.2c). Stale means
      // the browser is treated as not running.
      if (record !== undefined && record.browserUuid !== undefined) {
        return 'live';
      }

      // ── The recovery path, and it is one line for a reason ────────────
      //
      // **Forgetting the dead session is what makes reclaiming work.** The
      // memoised entry is a connection to a browser that is gone, and it is
      // handed to every page verb for the life of this process — so without
      // this, a caller that does the obvious correct thing (release, claim
      // again, drive the page) gets the same dead attachment each time and
      // there is no way back from the tool surface at all.
      //
      // Dropping it sends the next caller through `acquire`, which makes the
      // observation, loses or wins the launch race in the store like any
      // other caller, and starts a browser. Nothing here launches anything
      // itself: a second process launching against one profile directory is
      // the measured silent-collision failure the race exists to prevent.
      //
      // **Nothing is detached and no browser is ended.** There is nothing to
      // detach from — the browser is the thing that went away — and this
      // service never ends a browser (`browser_scoped.never`, §7.3).
      settled.delete(browser);
      inFlight.delete(browser);

      // ── A browser that was never started is NOT a browser that died ────
      //
      // The distinction is the whole reason this reads the row, and getting
      // it wrong breaks the ordinary path rather than an edge case: **a lease
      // is granted before any browser exists.** Acquisition is lazy, so the
      // normal life of a lease is claim, then status, then a page verb that
      // finally causes the launch — and on a machine with no browser
      // installed at all, that launch never comes and the lease is still
      // perfectly valid for everything that does not need a page.
      //
      // Both states look identical from the profile directory: no verified
      // record either way. What separates them is what the store was told.
      // `recordLaunched` moves the row to `running`, so a row that says
      // `running` while nothing answers is a browser that **has died**;
      // `stopped` is one that was never started, and a lease against it is
      // waiting for a launch rather than holding a corpse.
      const row = options.store.db
        .prepare<[BrowserId], { state: string }>('SELECT state FROM browsers WHERE id = ?')
        .get(browser);
      return row?.state === 'running' ? 'gone' : 'unknown';
    } catch {
      // **`unknown`, never `gone`.** A probe that could not be carried out —
      // an unreadable profile directory, a fetch that threw rather than
      // answering — has observed nothing, and reporting a browser dead on the
      // strength of a failed observation would end working leases on a
      // machine having an unrelated bad moment. Not knowing is a state this
      // result can express precisely so it does not have to be guessed at.
      return 'unknown';
    }
  };

  const holds = (browser: BrowserId): boolean => settled.has(browser) || inFlight.has(browser);

  const live = (browser: BrowserId): boolean =>
    settled.get(browser)?.isConnected() ?? inFlight.has(browser);

  const detach = async (browser: BrowserId): Promise<void> => {
    const open = settled.get(browser);
    settled.delete(browser);
    inFlight.delete(browser);
    await open?.detach().catch(() => undefined);
  };

  return {
    session,
    liveness,
    holds,
    live,
    detach,
    close: async () => {
      for (const open of settled.values()) {
        try {
          await open.detach();
        } catch {
          // The browser is adopted and outlives this process regardless.
        }
      }
      settled.clear();
      inFlight.clear();
    },
  };
}

/**
 * Perform one adoption: ask the store what to do, then do it.
 *
 * ── The order is the rule, and it is the reason this is not two lines ────
 *
 * `SCHEMA.md` §2.4b: no browser work inside the arbitration transaction. So
 * the observation is made **before** the transaction opens, the transaction
 * decides, and the launch happens **after** it commits. `adoption.ts` says the
 * same thing from the other side — its `runningRecord` is a parameter *"for
 * one reason: reading it means talking to a browser, and this runs inside the
 * transaction"*.
 *
 * The consequence, which `decideAdoption` also states: the observation can be
 * stale by the time the transaction opens, and the `starting` state is what
 * covers the gap rather than the observation being made more carefully.
 */
async function acquire(
  driver: BrowserDriver,
  browser: BrowserId,
  options: BrowserSessionProviderOptions,
): Promise<BrowserSession> {
  // **An attached browser skips the adoption transaction entirely.** The
  // race answers "who launches this browser", and nobody launches an
  // attached one — §13n and step twelve are explicit that this service
  // never starts, never closes, and never writes to it. Running the race
  // over it would let this service's store claim a launch state for a
  // process that is a person's own, which is the exact shape the step's
  // `state != 'stopped' OR pid IS NULL` invariant exists to forbid.
  if (options.environment.attachedBrowsers.includes(browser)) {
    return acquireAttached(browser, options);
  }

  const isRunning = options.isRunning ?? browserIsRunning;
  const profileDir = profileDirectory(options.environment.profileRoot, browser);

  const observed = await isRunning(profileDir);
  const decision = await decideAdoption(
    options.store,
    browser,
    observed === undefined || observed.browserUuid === undefined
      ? undefined
      : { endpoint: observed.endpoint, browserUuid: observed.browserUuid },
  );

  return performDecision(driver, decision, profileDir, options);
}

/**
 * Open an attached session: a bridge to a person's browser, not a launch.
 *
 * ── Why the adoption path is not walked here, and what carries over ─────
 *
 * No observation (`isRunning` reads a discovery record this service writes,
 * and it writes none for an attached browser), no transaction, and no
 * `recordLaunched`/`recordLaunchFailed` — the row stays `stopped` with no
 * pid, which is the state step twelve built its invariant around, and a
 * "launch failure" here would record something about a process this service
 * has never touched. **The row is not touched at all**: the claim that
 * resolved to this browser already wrote it (`claim.ts`), and the memo's
 * once-per-browser rule is what keeps this from racing even that.
 *
 * ── The refusal when the extension id is absent, and why it is defensive ─
 *
 * `config/environment.ts` refuses a spawn where `BROKER_ATTACHED_BROWSERS`
 * is non-empty and `BROKER_ATTACHED_EXTENSION_ID` is not set, so a valid
 * configuration cannot arrive here without one. The check is still written
 * because the alternative — handing `undefined` to the relay as an Origin to
 * match against — is a bridge that accepts *no* connection and hangs on a
 * wait nobody set up; a named refusal says which knob to turn, and it costs
 * one line against the one caller that could bypass the config (a test).
 *
 * ── `clientName`: the configured name, and what that defers ─────────────
 *
 * §3.4 wants the claim's purpose shown in the tab group's title, and the
 * honest answer is that a *session* cannot carry it: the memo holds one
 * session per browser per process, serving every lease against that browser,
 * while the purpose belongs to one claim. Putting the first lease's purpose
 * on the group every later lease shares would be a fact about the wrong
 * caller — the lease-scoped directory problem {@link
 * BrowserSessionProviderOptions.artifacts} documents, one level over. The
 * configured browser name is the one label that is true of every lease and
 * carries nothing personal. Purpose-in-title belongs with the row that
 * carries purpose per lease.
 */
async function acquireAttached(
  browser: BrowserId,
  options: BrowserSessionProviderOptions,
): Promise<BrowserSession> {
  const extensionId = options.environment.attachedExtensionId;
  if (extensionId === undefined) {
    throw new StartupRefusal(
      'attached.bad_extension_id',
      `The attached browser "${browser}" cannot be reached: no extension id is configured to route an attach to, so the relay would accept no connection at all. Set BROKER_ATTACHED_EXTENSION_ID, or empty BROKER_ATTACHED_BROWSERS to leave the capability off.`,
    );
  }
  const token = attachedTokenFor(options.environment, browser);
  // The binary `BROKER_BROWSER_<NAME>_PATH` names for this attached browser.
  // The doctor has always checked it exists; this is where it is *used*: the
  // open path runs it on the connect URL, which is the only way the
  // extension learns the relay's per-lease endpoint. Absent, the opener
  // refuses `attached.no_binary` — the doctor's row stops being a note and
  // becomes a requirement.
  const browserPath = options.environment.browserPaths.get(browser);
  // The profile directory `BROKER_BROWSER_<NAME>_PROFILE` names for this
  // attached browser (§13s) — which profile of a person's browser the connect
  // page opens in. Absent, the browser's own default profile is used: the
  // single-profile case needs no configuration, and two names that would
  // resolve to one profile already refused the spawn back in
  // `config/environment.ts`.
  const profileDirectory = options.environment.attachedProfiles.get(browser);
  const open = options.attachedOpener ?? openAttachedSession;
  return open({
    browser,
    clientName: options.environment.browserLabels?.get(browser) ?? browser,
    extensionId,
    ...(token === undefined ? {} : { token }),
    ...(browserPath === undefined ? {} : { browserPath }),
    ...(profileDirectory === undefined ? {} : { profileDirectory }),
    ...(options.artifacts === undefined
      ? {}
      : { outputDirectory: path.join(options.artifacts.root, 'snapshots') }),
    // S2's acting half. The act list gates the session door exactly as the
    // service door gates the wire; the grant secret is carried to the
    // session that verifies against it and nowhere else — it is never
    // logged, and the action-log sink below writes verdicts, not tokens.
    // A source, asked at each decision: the session sees an edit to the list's
    // file on its next act, not only on its next lease.
    attachedActSites: actSiteSourceOf(options.environment),
    ...(options.environment.ownerGrantSecret === undefined
      ? {}
      : { ownerGrantSecret: options.environment.ownerGrantSecret }),
    // The `attached_actions` table (step 13). An insert outside any
    // arbitration transaction, on the store's own connection, the way the
    // ledger's post-commit `append` lands: the decision is already durable
    // and the audit row must survive the browser half failing afterwards.
    actionLog: (entry) => {
      options.store.db
        .prepare<
          {
            claimId: string;
            driverTabId: string;
            verb: string;
            ref: string | null;
            accessibleName: string | null;
            host: string;
            outcome: string;
          },
          void
        >(
          `INSERT INTO attached_actions
             (claim_id, driver_tab_id, verb, ref, accessible_name, host, outcome)
           VALUES (@claimId, @driverTabId, @verb, @ref, @accessibleName, @host, @outcome)`,
        )
        .run({
          claimId: entry.claimId,
          driverTabId: entry.driverTabId,
          verb: entry.verb,
          ref: entry.ref ?? null,
          accessibleName: entry.accessibleName ?? null,
          host: entry.host,
          outcome: entry.outcome,
        });
    },
  });
}

/** Do what the transaction decided, outside it. */
async function performDecision(
  driver: BrowserDriver,
  decision: AdoptionDecision,
  profileDir: string,
  options: BrowserSessionProviderOptions,
): Promise<BrowserSession> {
  const { browser } = decision;

  if (decision.action === 'attach') {
    return driver.attach(browser, {
      endpoint: decision.endpoint,
      browserUuid: decision.browserUuid,
    });
  }

  if (decision.action === 'wait') {
    return waitForWinner(driver, browser, profileDir, options);
  }

  // This caller won the race, and the row says `starting` until it says
  // otherwise. **Both outcomes have to be recorded**: `adoption.ts` is
  // explicit that a winner which fails and does not release the race leaves
  // every later caller waiting for a launch that is never coming.
  try {
    const started = await driver.coldStart({
      browser,
      profileDirectory: profileDir,
      // The kind, not the name: `BROKER_REGULAR_BROWSERS=work` is a legal
      // configuration, and the name fallback would launch a signed-in
      // browser headless — without the keeper the headed rule exists for
      // (§3.15). The environment lists are the one place that knows which
      // list this name sits in.
      mode: modeFor(
        browser,
        kindOfConfigured(browser, {
          regular: options.environment.regularBrowsers,
          private: options.environment.privateBrowsers,
        }),
      ),
    });
    const described = started.describe();
    await recordLaunched(options.store, browser, {
      pid: described.pid,
      endpoint: described.discovery.endpoint,
      // A session that connected has read the browser's own identifier, so
      // this is the verified one rather than the one off disk.
      browserUuid: described.discovery.browserUuid ?? '',
    });
    return started;
  } catch (error) {
    await recordLaunchFailed(options.store, browser);
    throw error;
  }
}

/**
 * Wait for the caller that won the race, and attach to what it started.
 *
 * ── Row #55, settled ──────────────────────────────────────────────────────
 *
 * `SCHEMA.md` §1.2b named two candidate moments and refused to conflate
 * them: the winner **recording** that it launched, and the winner's
 * debugging endpoint **accepting a connection**. Only the second is what a
 * loser can actually attach to, so only the second is what this waits for.
 *
 * **The signal is `browserIsRunning`, unchanged** — §1.2c's own liveness
 * (the endpoint answers) plus identity (the browser's own identifier
 * matches, because ports are reused) check, the one every attach in this
 * file already trusts. This row does not add a second verification: it is
 * `readDiscoveryRecord` + `verifyDiscoveryRecord` under `src/browser/real.ts`,
 * called here exactly as `acquire`'s own observation calls it. A caller that
 * wrote a second check here would be trusting a claim by two different
 * routes that could disagree; there is one route.
 *
 * **The bound is `environment.launchReadinessTimeoutSeconds`**
 * (`BROKER_LAUNCH_READINESS_TIMEOUT_SECONDS`, `.env.example`) — a poll
 * ceiling, never a sleep. Somebody has to do something when the decision
 * comes back `wait`, and there are exactly three options: return a session
 * that is not one, block forever, or poll with a ceiling. The first is the
 * dishonesty this whole row exists to remove and the second turns one failed
 * launch elsewhere into a hung process here — so this polls, and when the
 * ceiling is reached it **refuses, naming what it waited for**, rather than
 * proceeding as if it had a browser. A `StartupRefusal` is the same shape
 * every other refusal in this module takes, and its message says a caller is
 * *still starting*, never that the browser *died* — those are different
 * facts and this function has evidence for only one of them.
 *
 * It is deliberately the most minimal shape that can be correct:
 *
 * - **It launches nothing.** A loser that started its own browser would be the
 *   second process against one profile directory, which is the measured
 *   silent-collision failure the race exists to prevent.
 * - **It concludes nothing from the ceiling.** Timing out is reported as *this
 *   caller stopped waiting*, not as *the winner failed*. Nothing here writes
 *   to the `browsers` row, so the winner keeps its race and the next caller
 *   asks the same question again.
 * - **It is the ordinary positive test.** The loop asks `browserIsRunning`,
 *   which verifies the endpoint answers **and** that the browser identifies
 *   itself as the one on the record — the same check every other path here
 *   makes, and the reason a stale record plus a reused port cannot be mistaken
 *   for a live browser.
 *
 * `sleepImpl`/`nowImpl` are injected, following the seam convention
 * `launch.ts` established for `fetchImpl`/`spawnImpl`/`killImpl`: a test that
 * proves "refuses at the bound" by actually waiting out a 30-second default
 * would be a slow, flaky proxy for the same assertion a fake clock makes
 * instantly and exactly.
 */
async function waitForWinner(
  driver: BrowserDriver,
  browser: BrowserId,
  profileDir: string,
  options: BrowserSessionProviderOptions,
): Promise<BrowserSession> {
  const isRunning = options.isRunning ?? browserIsRunning;
  const timeoutMs =
    options.waitTimeoutMs ?? options.environment.launchReadinessTimeoutSeconds * 1000;
  const intervalMs = options.waitPollIntervalMs ?? WAIT_POLL_INTERVAL_MS;
  const sleep =
    options.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.nowImpl ?? Date.now;
  const deadline = now() + timeoutMs;

  for (;;) {
    // §1.2c's two checks, unchanged: liveness (the endpoint answers) and
    // identity (the browser's own identifier matches the record, since ports
    // are reused). A record that fails either is stale, and a stale record is
    // reported here exactly as "not yet reachable" — indistinguishable from
    // the winner still starting, which is the honest state: this function
    // cannot tell "not up yet" from "up as something else" apart from "not up
    // yet", and it does not pretend to.
    const record = await isRunning(profileDir);
    if (record !== undefined && record.browserUuid !== undefined) {
      return driver.attach(browser, record);
    }

    if (now() >= deadline) {
      throw new StartupRefusal(
        'launch.explicit_profile_dir',
        `Another caller is starting the ${browser} browser and it did not become reachable within ${String(timeoutMs)}ms. This is a caller that is still starting, not a browser that has died: nothing here observed a failure, only the absence of a verified discovery record before the bound. Nothing was launched here either way: a second browser against one profile directory hands its address to the first and opens no endpoint of its own. Try again — the browser may still be starting.`,
      );
    }

    await sleep(intervalMs);
  }
}
