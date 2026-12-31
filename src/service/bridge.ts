import type { Database } from 'better-sqlite3';

import type { BrokerService, OperationOutcome, OperationRequest } from '../adapter/service-seam.ts';
import type { OperationName } from '../adapter/operations.ts';
import { resolveAutomationProbe } from '../browser/automation-probe.ts';
import type { Environment } from '../config/environment.ts';
import {
  discoveryProbesFromStore,
  runDoctor,
  runningFromDiscoveryProbe,
} from '../doctor/report.ts';
import { inspectProfileSessionsForOrigin } from '../doctor/session.ts';
import { BrokerError } from '../errors.ts';
import {
  recordFeedback,
  refuseSubmission,
  isFeedbackCategory,
  type FeedbackSubmission,
} from '../feedback/record.ts';
import { hashKey } from './keys.ts';
import { SIGNABLE_BROWSER } from './operations/sign-in.ts';
import { CallRefusal } from './refusals.ts';
import type { Broker } from './broker.ts';

/**
 * The join between the service and the routes: a {@link Broker} presented as
 * the one-method {@link BrokerService} every adapter calls.
 *
 * ── Why this file has to exist at all ───────────────────────────────────
 *
 * The two shapes are deliberately different and neither is wrong.
 * {@link Broker} is ten typed methods because an internal caller should not be
 * able to pass a claim's arguments to a release. {@link BrokerService} is one
 * method over an opaque record because a *route* must not be able to compose
 * two service calls and present the result as one operation — the seam the
 * `service-seam.ts` header describes as "the seam through which a route grows
 * its own rules". Bridging them is therefore translation work with a home of
 * its own, rather than a cast either side could have avoided.
 *
 * ── What this file may decide, which is nothing ─────────────────────────
 *
 * `CLAUDE.md`: **every adapter is a thin shell over a service call**, and no
 * adapter may reach the database or a guard directly. This sits below the
 * adapters and above the service, and it holds to the same rule: it shapes
 * arguments and it names one operation. Every question of whether an
 * operation is *allowed* — is the key real, is the lease live, is the tab
 * this lease's, is there capacity — is decided inside the arbitration
 * transaction, after this function has handed off, and this file re-checks
 * none of it.
 *
 * The one place that claim needs defending is {@link tabForKey}; its own
 * comment does the defending.
 */

/** Read an argument under either the surface spelling or the service one. */
function argument(args: Readonly<Record<string, unknown>>, ...names: readonly string[]): unknown {
  for (const name of names) {
    const value = args[name];
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/**
 * The lease key, as both surfaces spell it.
 *
 * The tool surface names it `lease_key` and the command line takes
 * `--lease-key`, which `parseArguments` normalises to the same word. `key` is
 * accepted too because it is the name the service's own inputs use, and a
 * caller driving the dispatcher in process writes the service's spelling.
 */
function keyFrom(args: Readonly<Record<string, unknown>>): string {
  const value = argument(args, 'lease_key', 'leaseKey', 'key', 'lease');
  if (typeof value !== 'string' || value.length === 0) {
    throw new CallRefusal(
      'key_missing',
      'This operation carries your lease key, written out on the call. It was returned once by the claim that granted the lease and is not recoverable from anywhere else.',
    );
  }
  return value;
}

/**
 * The lease key where omitting it is a question rather than a mistake.
 *
 * Only `status` uses this, and only because a caller asking *"is anything
 * working"* may hold no lease — which is the state it is most often asked
 * from (§3.3).
 *
 * **An empty string reads as absence**, for the reason
 * {@link asOptionalString} gives: a shell cannot express the difference
 * between `--lease-key ''` and no flag at all, and no lease has the empty
 * string for a key. A caller that meant to pass one and passed nothing gets
 * the pool answer rather than a refusal — which is a real cost, and the
 * smaller one: the alternative is refusing the caller who correctly omitted
 * it, on the one call that exists to be reachable when things are wrong.
 */
function optionalKeyFrom(args: Readonly<Record<string, unknown>>): string | undefined {
  return asOptionalString(argument(args, 'lease_key', 'leaseKey', 'key', 'lease'));
}

/**
 * The tab this lease holds.
 *
 * ── Why the tab is looked up rather than taken from the caller ──────────
 *
 * `SCHEMA.md` §2.3: **a lease is one tab**, and §3.4 states the consequence
 * outright — "there is no `tabs` argument, and its absence is the model...
 * nothing that takes a list of tabs, not as a restriction but because there
 * was never more than one to list". So no surface offers a tab argument and
 * none should; the tab is a fact about the lease, and the caller naming it
 * again could only ever be a way to name a different one.
 *
 * The service's inputs still carry `tabId` because the service is addressed
 * by tab, so somebody has to turn the one into the other. That is this
 * function, and it is a **read taken to shape an input**, not a decision:
 *
 * - It authorises nothing. `resolveOwnedTabOrRefuse` re-resolves the tab inside the
 *   arbitration transaction and refuses with `tab.owned` if it does not
 *   belong to the lease the key names. A wrong answer here is caught there.
 * - It is not the read the reader rule (§2.4, §5.2) forbids. That rule exists
 *   because liveness is *derived* rather than stored, so a route printing
 *   `state` from a table would report leases that do not exist. Nothing
 *   derived is read here and nothing is reported to the caller from it — the
 *   value goes into the service call and the service decides.
 * - It cannot widen access. It selects only tabs whose `claim_id` is the
 *   claim the presented key hashes to, so a caller without the key resolves
 *   nothing.
 *
 * A key matching no claim resolves nothing, and the empty string is passed
 * through so that the transaction produces the ordinary `unrecognised_key`
 * refusal from `resolveLease` — refusing here would answer a different
 * question in a different order, and §3.14's ordering is a property callers
 * branch on.
 */
function tabForKey(db: Database, key: string): string {
  const row = db
    .prepare(
      `SELECT t.id AS tabId
         FROM tabs t
         JOIN claims c ON c.id = t.claim_id
        WHERE c.key_hash = @keyHash
          AND t.state IN ('opening', 'open')
        ORDER BY t.created_at DESC
        LIMIT 1`,
    )
    .get({ keyHash: hashKey(key) }) as { tabId: string } | undefined;

  return row?.tabId ?? '';
}

/**
 * Turn a thrown refusal into the outcome shape a route returns.
 *
 * Only {@link BrokerError} is caught. Anything else is a fault rather than a
 * decision, and swallowing it here would turn a broken build into a refusal
 * a caller would retry forever.
 */
function refusalFrom(error: BrokerError): OperationOutcome {
  const detail = error instanceof CallRefusal ? error.detail : undefined;
  return {
    outcome: 'refused',
    code: error instanceof CallRefusal ? error.code : error.rule,
    rule: error.rule,
    message: error.message,
    ...(detail === undefined || Object.keys(detail).length === 0 ? {} : { details: detail }),
  };
}

/** Everything a service call may reach, handed in rather than found. */
export interface BridgeOptions {
  readonly broker: Broker;
  /**
   * The store connection, for the two things a {@link Broker} does not offer:
   * resolving a lease's tab, and the feedback row.
   *
   * It is the *same* handle the broker was built on, deliberately. Two
   * connections would let this file read a snapshot the service is midway
   * through changing.
   */
  readonly db: Database;
  /**
   * Where this installation keeps its store, its roots and its browsers.
   *
   * Needed by `doctor` alone, which reports on the installation rather than
   * on a lease — the roots it writes to, the store it opens, the browsers it
   * is configured for. None of that is reachable from a {@link Broker}, which
   * is addressed by lease and by tab.
   *
   * **Optional, so that a caller constructing a bridge without one gets a
   * refusal rather than a crash.** The tests that drive the service directly
   * build a broker over a temporary store and have no environment to hand;
   * they do not call `doctor`, and a required field would have made every one
   * of them construct something they have no use for.
   */
  readonly environment?: Environment;
}

/**
 * Present a {@link Broker} as the {@link BrokerService} the routes call.
 *
 * Every branch below is one broker method with its arguments shaped, and the
 * shaping is the whole of what happens between the route and the service.
 */
export function serviceFor(options: BridgeOptions): BrokerService {
  const { broker, db, environment } = options;

  const perform = async (request: OperationRequest): Promise<OperationOutcome> => {
    try {
      const value = await dispatch(request);
      return { outcome: 'accepted', value };
    } catch (error) {
      if (error instanceof BrokerError) {
        return refusalFrom(error);
      }
      throw error;
    }
  };

  /** One request, one service call. The `switch` is exhaustive by type. */
  const dispatch = async (
    request: OperationRequest,
  ): Promise<Readonly<Record<string, unknown>>> => {
    const args = request.arguments;
    const operation: OperationName = request.operation;

    switch (operation) {
      case 'claim': {
        // **Omitted, not empty.** `browser` is optional (§3.2): unstated
        // resolves to the first signed-in browser, which the tool description
        // promises is "what most work wants". Coercing an absent argument to
        // `''` turned that documented default into `claim.browser_known`
        // refusing a browser named `""` — on the very first call a new caller
        // makes, and for an argument they were told they could leave out.
        // Keeping absence absent is what makes the resolution the service
        // already implements reachable.
        const browser = asOptionalString(argument(args, 'browser'));
        const result = await broker.claim({
          sessionId: asString(argument(args, 'session_id', 'sessionId')),
          ...(browser === undefined ? {} : { browser }),
          purpose: asString(argument(args, 'purpose')),
          ...(argument(args, 'storage_seed', 'storageSeed') === undefined
            ? {}
            : { storageSeed: argument(args, 'storage_seed', 'storageSeed') }),
        });
        return { ...result };
      }

      // **Two questions behind one name, chosen by whether a key arrived.**
      // With a key: where *your* lease stands, extended by the asking, exactly
      // as before. Without: where the *pool* stands.
      //
      // The key is read through `optionalKeyFrom` rather than `keyFrom`, so
      // `check-argument-reachability` still sees `lease_key` read under this
      // operation's own branch — the argument did not become unreachable, it
      // became optional.
      //
      // **Why the keyless half is not simply `status` with the lease parts
      // omitted:** it must not renew anything and must not sweep on a
      // caller's behalf, so it cannot be the arbitration handler with a
      // branch in it. It is a separate read, and `broker.poolStatus` is where
      // it lives.
      case 'status': {
        const key = optionalKeyFrom(args);
        if (key === undefined) {
          return { ...(await broker.poolStatus()) };
        }
        return { ...(await broker.status({ key })) };
      }

      case 'release':
        return { ...(await broker.release({ key: keyFrom(args) })) };

      case 'navigate': {
        const key = keyFrom(args);
        return {
          ...(await broker.navigate({
            key,
            tabId: tabForKey(db, key),
            url: argument(args, 'url'),
            // **Coercion only, never validation** — the same split
            // `viewportFrom` documents at length, and here for the same
            // reason. A command line produces flat strings and nothing else,
            // so a wait that was never coerced would be a number no
            // command-line caller could type: it would reach the integer guard
            // as text and be refused however correctly it was written.
            //
            // Whether the number is whole, positive and within the lease is
            // the operation's decision, on the ledger. Unparseable text
            // becomes `NaN` and is handed on deliberately, so it fails that
            // guard and produces the refusal naming the range rather than a
            // different one invented here.
            waitMs: asInteger(argument(args, 'wait_ms', 'waitMs')),
          })),
        };
      }

      case 'act': {
        const key = keyFrom(args);
        // The owner grant is **passed through as text, untouched**: this
        // layer never parses, logs, or re-serialises it, and the only place
        // it is examined is the attached session that verifies it against
        // the configured secret. The agent's own calls never carry one —
        // the field exists for the operator-side retry path, and a refusal
        // naming its failure quotes the verdict, never the token.
        const ownerGrant = argument(args, 'owner_grant', 'ownerGrant');
        return {
          ...(await broker.act({
            key,
            tabId: tabForKey(db, key),
            request: actionFrom(args),
            // A text token is handed on untouched — including an empty one,
            // which the session reads as a present-but-unverifiable grant
            // (`forged`) rather than as absence, because "I carried a token"
            // and "I did not" are different claims to make. Anything that
            // is not text at all is treated as absent.
            ...(typeof ownerGrant === 'string' ? { ownerGrant } : {}),
          })),
        };
      }

      case 'read': {
        const key = keyFrom(args);
        // Read once into a name, rather than called twice inside the spread
        // the way `what` is. Both spellings satisfy the reachability check;
        // this one is a fraction clearer about the value being carried, and
        // `find` is a string a caller may reasonably have typed `""` into —
        // which the resolver refuses with a message, rather than silently
        // treating as absent the way a truthiness test here would.
        const find = argument(args, 'find');
        // The inline window, coerced only and never validated: `--offset
        // 4000` from the command line is text, and an uncoerced one would
        // reach the integer guard as a string and be refused however correctly
        // it was written — the same split `wait_ms` keeps above. Whether the
        // numbers are whole, in range, and meaningful without `inline` is
        // `resolveReadWindow`'s decision, on the ledger.
        const inline = argument(args, 'inline');
        const offset = argument(args, 'offset');
        const limit = argument(args, 'limit');
        return {
          ...(await broker.read({
            key,
            tabId: tabForKey(db, key),
            ...(argument(args, 'what', 'artifacts') === undefined
              ? {}
              : { artifacts: artifactsFrom(argument(args, 'what', 'artifacts')) }),
            ...(find === undefined ? {} : { find }),
            ...(inline === undefined ? {} : { inline: asBoolean(inline) }),
            ...(offset === undefined ? {} : { offset: asInteger(offset) }),
            ...(limit === undefined ? {} : { limit: asInteger(limit) }),
          })),
        };
      }

      case 'evaluate': {
        const key = keyFrom(args);
        // Passed through as text, untouched, on the same terms as `act`'s:
        // the only place it is examined is the attached session that verifies
        // it against the expression's digest, and nothing here parses, logs
        // or re-serialises it.
        const ownerGrant = argument(args, 'owner_grant', 'ownerGrant');
        return {
          ...(await broker.evaluate({
            key,
            tabId: tabForKey(db, key),
            expression: argument(args, 'expression'),
            ...(typeof ownerGrant === 'string' ? { ownerGrant } : {}),
          })),
        };
      }

      case 'capture': {
        const key = keyFrom(args);
        const fullPage = argument(args, 'full_page', 'fullPage');
        const selector = argument(args, 'selector');
        // The tool surface spells it `compare_to` and the command line
        // `--compare-to`, which `parseArguments` normalises to `compare_to`
        // by turning dashes into underscores — so both surfaces arrive at
        // the same key and the command line needs no entry of its own. The
        // camel spelling is accepted too, for a caller driving the dispatcher
        // in process with the service's own vocabulary.
        // Read here, beside the two arguments that were already
        // being carried, because a surface that declares an argument and
        // drops it is worse than one that never offered it: the caller is
        // told the diff is available, passes it, and gets a capture with no
        // comparison and nothing saying why.
        const compareTo = argument(args, 'compare_to', 'compareTo');
        // The proof that a `compare_to` capture from an ended claim is the
        // caller's own: the earlier claim's key, presented because nothing
        // stored links the two claims and the key is the one thing the caller
        // has that a stranger cannot forge. `--compare-to-key` on the command
        // line normalises to `compare_to_key` the same way `--compare-to`
        // does, so every route arrives here under that name, and the tool
        // surface declares it (`tools.ts`) rather than refusing it as an
        // undeclared argument.
        const compareToKey = argument(args, 'compare_to_key', 'compareToKey');
        // The resolution rung and the written justification the top rung
        // requires. **Coercion only, never validation**, the same split the
        // wait above keeps: `validateCaptureTier` names the accepted words and
        // the pipeline decides whether a reason is owed, so an unrecognised
        // value is handed on deliberately and reaches the rule that can
        // explain it.
        //
        // Read here because the ladder they drive was built end to end and
        // connected to nothing: the pipeline refuses the top rung without a
        // reason, the `captures` table carries the column, and the telemetry
        // rollups query it — while no surface could populate either field. An
        // escalation rollup with no way to escalate does not report an empty
        // result, it reports "nobody escalates", which is a fact that is not
        // one.
        const tier = argument(args, 'tier');
        const reason = argument(args, 'reason');
        return {
          ...(await broker.capture({
            key,
            tabId: tabForKey(db, key),
            ...(fullPage === undefined ? {} : { fullPage: asBoolean(fullPage) }),
            ...(typeof selector === 'string' ? { selector } : {}),
            ...(typeof compareTo === 'string' && compareTo.length > 0 ? { compareTo } : {}),
            ...(typeof compareToKey === 'string' && compareToKey.length > 0
              ? { compareToKey }
              : {}),
            ...(tier === undefined ? {} : { tier }),
            ...(reason === undefined ? {} : { reason }),
          })),
        };
      }

      case 'download': {
        const key = keyFrom(args);
        const label = asOptionalString(argument(args, 'label'));
        return {
          ...(await broker.download({
            key,
            tabId: tabForKey(db, key),
            // Coercion only, never validation: the url stays `unknown` so the
            // `download.scheme_allowed` guard owns the refusal and its
            // explanation, rather than the bridge inventing a second one.
            url: argument(args, 'url'),
            // **Spread away when absent** — the label is optional and its
            // absence is the ordinary call, not an empty part of the name.
            ...(label === undefined ? {} : { label }),
          })),
        };
      }

      case 'tab_replace': {
        const key = keyFrom(args);
        return { ...(await broker.tab_replace({ key, tabId: tabForKey(db, key) })) };
      }

      case 'sign_in': {
        // **The tab is not an argument and must never become one.** A lease is
        // one tab (§2.3), so the operation resolves it from the lease itself —
        // the same rule `tabForKey` exists for, and the reason there is no
        // `tabForKey` call here: this operation reads its own tab inside the
        // transaction, where the answer is reconciled.
        return {
          ...(await broker.sign_in({
            key: keyFrom(args),
            what: asString(argument(args, 'what', 'signing_into', 'signingInto')),
            ...(argument(args, 'request_seconds', 'requestSeconds') === undefined
              ? {}
              : { requestSeconds: asSeconds(argument(args, 'request_seconds', 'requestSeconds')) }),
          })),
        };
      }

      case 'sign_in_saved': {
        const key = keyFrom(args);
        return {
          ...(await broker.sign_in_saved({
            key,
            tabId: tabForKey(db, key),
            login: argument(args, 'login'),
            // Handed on untouched: only the operation opens it, and nothing
            // on the way records it.
            ticket: argument(args, 'login_ticket', 'loginTicket'),
          })),
        };
      }

      case 'sign_in_done':
        return { ...(await broker.sign_in_done({ key: keyFrom(args) })) };

      case 'feedback':
        return await submitFeedback(db, args);

      // **The one operation that does not reach the broker**, because it does
      // not act on a lease, a tab or a browser — it reports on the
      // installation. It runs the same `runDoctor` the command line runs, so
      // the two routes answer from one implementation rather than from two
      // that could drift.
      //
      // Nothing here opens the arbitration transaction: no sweep, no ledger
      // row, no renewal. That is what keeps `arbitration.no_read_only_path`
      // (§7.3) true rather than bent — the rule is about arbitration paths,
      // and this is deliberately not one. See `isWriteOperation`.
      case 'doctor': {
        if (environment === undefined) {
          // **`unknown_operation` rather than a new code**, and it is the
          // honest one: `arbitration.registered` covers an operation named on
          // a surface that *this build* does not offer, which is exactly the
          // state a service constructed without an environment is in. It is
          // also the refusal a caller would get from a build predating this
          // tool, so a caller branching on the code handles both alike.
          //
          // Unreachable from either shipped executable — `runtime.ts` reads
          // the environment before it builds the service, so every real
          // caller has one. It is here because the type says the field is
          // optional and a service assembled by a test is entitled to an
          // answer rather than a crash.
          throw new CallRefusal(
            'unknown_operation',
            'This service was built without an environment, so there is nothing to report on. A doctor run reads the installation — its store, its roots and its configured browsers — rather than a lease.',
          );
        }
        return doctorReport(environment, db);
      }

      // **The second operation that does not reach the broker**, and the
      // second that is not an arbitration path: the per-origin session
      // check (§3.19). Like `doctor` it reports on the installation — here
      // one profile's cookie store, read off disk, read-only — and like
      // `doctor` it runs the same implementation the rest of the service
      // uses, so there is one answer and not a second one free to drift.
      //
      // **The origin is read here and nothing else is decided here.** The
      // host matching, the expiry cut and every cannot-answer branch belong
      // to `inspectProfileSessionsForOrigin` (`src/doctor/session.ts`), for
      // the reason `check-argument-reachability` states about this file:
      // there is one place to look, and a rule split between the bridge and
      // the module below it is a rule that holds on one route's vocabulary
      // and not the other's.
      case 'profile_sessions': {
        if (environment === undefined) {
          // The same refusal and the same reason `doctor` gives: a service
          // built without an environment has no profile root to read, and
          // the honest answer is the one a caller branching on the code
          // already handles.
          throw new CallRefusal(
            'unknown_operation',
            'This service was built without an environment, so there is no profile root to read. The per-origin session check reads the signed-in browser’s profile directory — a fact about the installation, not about a lease.',
          );
        }
        // **The same three-valued liveness reading the doctor's sign-in
        // check uses, and for the same reason**: whether a browser is
        // running is what decides whether a zero read means *nothing
        // flushed yet* or *no session stored* — see `runningFromDiscoveryProbe`
        // in `doctor/report.ts`, and the measured fact behind it in
        // `doctor/session.ts`. `undefined` stays `undefined` all the way
        // down; a collapsed `false` is how this check once reported a
        // confident negative on installations nobody had asked about.
        const discovery = discoveryProbesFromStore(db);
        const browserRunning = runningFromDiscoveryProbe(discovery?.[SIGNABLE_BROWSER]);
        return profileSessionsAnswer(environment, argument(args, 'origin'), browserRunning);
      }
    }
  };

  return { perform };
}

/**
 * The preconditions report, shaped for a route rather than for a terminal.
 *
 * ── Why this shapes and does not diagnose ───────────────────────────────
 *
 * Every check is `runDoctor`'s, unchanged and un-reimplemented. `SCHEMA.md`
 * §8 is the claim that makes that mandatory — *the same rules through every
 * door* — and a second diagnosis written for this route would be a second
 * answer free to drift from the command line's. So this is translation only:
 * the same report, rendered as fields.
 *
 * ── What it deliberately omits, and what it deliberately keeps ──────────
 *
 * **No summary verdict.** §4.4 is explicit that collapsing preconditions into
 * one word is what this command declines to do, and a `healthy: true` here
 * would reintroduce on this route exactly what the other one refuses. The
 * caller gets every check with its own status, and `failures` is a count
 * rather than a judgement.
 *
 * **The remedies are kept**, and they are the reason this tool is worth its
 * place on the surface. A caller that can read *"ten tabs have been waiting
 * on a close for longer than 600 seconds — run `broker reconcile regular`
 * from a shell"* can hand a person one command. A caller that can only see
 * that its navigations fail reports "the browser is broken", which is what
 * happened before this existed.
 *
 * **`storeLocation` is a path on the machine**, and it is included because
 * the report is meaningless without saying what it examined — a caller
 * looking at a report from the wrong store would draw confident wrong
 * conclusions. It is the same path the command line prints on its first line.
 *
 * **`runningOn` is the sibling of that on the other axis**: the store answers
 * *what was examined*, the hostname answers *where*. It rides on this route
 * because *where did this land* is the first question the remote-spawn
 * topology raises (§13t), and this is the route a remote chat calls.
 */
function doctorReport(
  environment: Environment,
  db: Database | undefined,
): Readonly<Record<string, unknown>> {
  // The same probes the command line supplies at its own call site, and for
  // the reason recorded there: both checks report `unknown` regardless of the
  // truth when nothing supplies them, so a route that omitted them would ship
  // a report that could not fail.
  //
  // **The discovery probe was missing from that list, and this comment was
  // already the argument for including it.** Two probes were named and wired;
  // `discovery` was neither, on both routes, in every shipped build. The
  // resulting failure was worse than the one the comment describes: an absent
  // discovery probe did not make a check unable to fail, it made the sign-in
  // check unable to be *right*, because the fabricated `{recorded: false}`
  // standing in for it was read downstream as a measurement that no browser
  // was running.
  const discovery = discoveryProbesFromStore(db);
  const report = runDoctor(environment, db, {
    configuredTabBudget: environment.tabBudget,
    automation: resolveAutomationProbe(),
    ...(discovery === undefined ? {} : { discovery }),
  });

  return {
    store: report.storeLocation,
    runningOn: report.runningOn,
    exitCode: report.exitCode,
    // Counted rather than summarised: a caller branches on whether anything
    // failed without having to re-derive it, and still reads which.
    failures: report.checks.filter((check) => check.status === 'failed').length,
    checks: report.checks.map((check) => ({
      id: check.id,
      group: check.group,
      status: check.status,
      detail: check.detail,
      ...(check.remedy === undefined ? {} : { remedy: check.remedy }),
    })),
  };
}

/**
 * The per-origin session answer, shaped for a route rather than for a
 * terminal (§3.19).
 *
 * Translation only, the rule {@link doctorReport} states: the read is
 * `inspectProfileSessionsForOrigin`'s, unchanged and un-reimplemented, and
 * this is the fields a caller branches on. The evidence vocabulary is the
 * doctor's, and the cookies are the §3.9 shape — names, hosts, expiries and
 * flags, **never values**: the probe type carries no value column, so there
 * is no step here at which one could be added and none for a later edit to
 * forget removing.
 *
 * **`running` is absent exactly when nobody measured it.** A default `false`
 * beside the answer would say *no browser is running* on installations no
 * probe was supplied for, and the zero branch below it in `session.ts` turns
 * on exactly that difference.
 */
function profileSessionsAnswer(
  environment: Environment,
  origin: unknown,
  browserRunning: boolean | undefined,
): Readonly<Record<string, unknown>> {
  const probe = inspectProfileSessionsForOrigin(
    environment.profileRoot,
    SIGNABLE_BROWSER,
    origin,
    ...(browserRunning === undefined ? [] : [{ browserRunning }]),
  );
  return {
    // The host the answer is about: the normalized one on success, the
    // caller's own trimmed string on a shape failure, so the reason below
    // can be checked against what was actually received.
    origin: probe.host,
    browser: SIGNABLE_BROWSER,
    ...(probe.browserRunning === undefined ? {} : { running: probe.browserRunning }),
    evidence: probe.evidence,
    ...(probe.cookies === undefined ? {} : { cookies: probe.cookies }),
    ...(probe.storeRelativePath === undefined
      ? {}
      : { storeRelativePath: probe.storeRelativePath }),
    ...(probe.reason === undefined ? {} : { reason: probe.reason }),
  };
}

/**
 * A required string argument.
 *
 * Left as loose as the service's own inputs are: `ClaimInput.browser` is
 * `string` rather than the two-literal union precisely so that an unknown
 * browser is refused by `claim.browser_known` inside the transaction, on the
 * ledger, rather than by a route quietly. So this checks that a string
 * arrived and nothing about what it says.
 */
function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * An optional string argument: absent stays absent.
 *
 * The counterpart to {@link asString}, and the distinction is the whole
 * point. Coercing a missing optional argument to `''` does not produce "no
 * value" — it produces a value that happens to be empty, which every guard
 * downstream then has to treat as a real answer. `claim.browser_known`
 * correctly refused a browser named `""` for exactly that reason.
 *
 * An empty string from the caller is also read as absence. A shell cannot
 * easily express the difference between `--browser ''` and no flag at all, and
 * nothing in this service has a use for a browser whose name is empty, so
 * treating the two alike is what makes the default reachable from both
 * surfaces rather than only from the one that can omit a JSON key.
 */
function asOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') {
    return undefined;
  }
  return value;
}

/**
 * A duration in seconds, as each surface spells one.
 *
 * The command line has no types, so `--request-seconds=60` arrives as the two
 * characters. **A value that is not a number becomes `NaN` rather than being
 * refused here**, deliberately: the operation owns what a legal duration is,
 * and a route that refused first would answer a different question in a
 * different order than the other route does — the exact drift §8's parity
 * assertion exists to catch.
 */
function asSeconds(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

/**
 * A flag, as each surface spells one.
 *
 * The command line has no types: `--full-page` with no value parses to `true`
 * and `--full-page=true` parses to the four-character string. Both mean the
 * flag was set, and a route that treated the string as truthy-by-default
 * would also treat `--full-page=false` as set.
 */
function asBoolean(value: unknown): boolean {
  return value === true || value === 'true';
}

/**
 * The action, assembled from the three arguments the tool surface takes.
 *
 * `browser_act` takes `action`, `target` and `value` separately (§3.8) while
 * the service takes one request object, so the assembly happens somewhere.
 * It happens here rather than in either adapter, so both surfaces assemble it
 * identically — and it is assembly only: which action names are legal, and
 * which of them require an element reference, is validated inside the
 * operation.
 *
 * ── `target` on the surface is `ref` in the service, and it must be renamed ──
 *
 * The surface argument is described as "the element reference, from a
 * snapshot, where the action needs one", and every member of `ActionRequest`
 * that addresses an element spells that field `ref`. They are the same value
 * under two names, so one of them has to be translated into the other, and a
 * bridge that passed `target` through unchanged would build a request with
 * no `ref` at all — `act.ref_required` on every click, type, fill, select,
 * check and hover a caller ever sent, on both surfaces.
 *
 * `drag` is the one action addressing a second element, and it spells that
 * one `targetRef`; it is carried under its own name because it is a distinct
 * field rather than another spelling of this one.
 *
 * A request passed whole is passed through, which is what an in-process
 * caller writing the service's own spelling sends.
 */
function actionFrom(args: Readonly<Record<string, unknown>>): unknown {
  const whole = argument(args, 'request');
  if (whole !== undefined) {
    return whole;
  }

  const action = argument(args, 'action');
  if (action === undefined) {
    return undefined;
  }

  const ref = argument(args, 'ref', 'target');
  const value = argument(args, 'value');
  const targetRef = argument(args, 'target_ref', 'targetRef');
  const viewport = viewportFrom(args);
  const preferences = preferencesFrom(args);
  const response = responseFrom(args);
  const fields = fieldsFrom(args);
  const paths = pathsFrom(args);

  return {
    action,
    ...(ref === undefined ? {} : { ref }),
    ...(value === undefined ? {} : { value }),
    ...(targetRef === undefined ? {} : { targetRef }),
    ...(viewport === undefined ? {} : { viewport }),
    ...(preferences === undefined ? {} : { preferences }),
    ...(response === undefined ? {} : { response }),
    ...(fields === undefined ? {} : { fields }),
    ...(paths === undefined ? {} : { paths }),
  };
}

/**
 * The files an `upload` attaches, assembled from whatever the caller could
 * express.
 *
 * A list on the tool surface and a repeatable `--path` on the command line,
 * which produces either one string or an array of them depending on how many
 * times it was written. Both spellings become a list, because "one file" and
 * "one file, and I only wrote the flag once" are the same request and a caller
 * should not have to know which shape the parser happened to produce.
 *
 * Anything that is not a string is handed on **unchanged** rather than
 * coerced. `validateAction` refuses it and says which entry is wrong; a
 * `String()` here would turn a caller's mistake into a filename nobody meant,
 * and the refusal would then be about a name the caller never wrote.
 */
function pathsFrom(args: Readonly<Record<string, unknown>>): unknown {
  const given = argument(args, 'paths');
  if (given !== undefined && Array.isArray(given)) {
    return given;
  }

  const flag = argument(args, 'path');
  if (flag === undefined) {
    return given;
  }
  return Array.isArray(flag) ? flag : [flag];
}

/**
 * The viewport a `resize` sets, assembled from whatever the caller could
 * express.
 *
 * ── Why this exists: the refusal was unsatisfiable ──────────────────────
 *
 * `validateAction` wants `viewport: { width, height }` — an object of two
 * integers. The command line produces flat strings and nothing else, so there
 * was **no argument a command-line caller could type that would ever parse**.
 * A field session tried `--value 390x844`, `390,844`, `"390 844"`, the JSON
 * object, and `--width 390 --height 844`, and got the identical refusal every
 * time:
 *
 * > A resize sets the tab's viewport, so it needs a width and a height in
 * > pixels.
 *
 * Every one of those *is* a width and a height in pixels. The message
 * describes the semantics and never the syntax, so it reads as though the
 * caller supplied the wrong kind of thing when they supplied the wrong shape
 * of thing — and there was no shape that worked. Adding the syntax to the
 * message would have been a fix for a different bug: the verb was
 * **unreachable**, not merely undocumented, and mobile-breakpoint review was
 * impossible on the only working client.
 *
 * ── What is accepted, and why more than one form ────────────────────────
 *
 * `--width 390 --height 844` is the documented pair, and `--value 390x844` is
 * accepted because it is what a person reaches for first and because a
 * viewport is conventionally written that way. Both arrive here as strings,
 * so both are coerced to integers; the tool surface's own object is passed
 * straight through, since a JSON caller can already say what it means.
 *
 * **Coercion only, never validation.** Whether a side is positive, whole and
 * within the bound is `requireViewportSide`'s decision, inside the operation,
 * on the ledger. A `NaN` from an unparseable word is handed on deliberately —
 * it fails that guard and produces the refusal a caller should get, rather
 * than a different one invented here.
 */
function viewportFrom(args: Readonly<Record<string, unknown>>): unknown {
  const given = argument(args, 'viewport');
  if (given !== undefined) {
    return given;
  }

  const width = argument(args, 'width');
  const height = argument(args, 'height');
  if (width !== undefined || height !== undefined) {
    return { width: asInteger(width), height: asInteger(height) };
  }

  // `--value 390x844`, and the two other separators a person reaches for.
  const value = argument(args, 'value');
  if (typeof value === 'string') {
    const sides = value.split(/[x×,\s]+/u).filter((part) => part !== '');
    if (sides.length === 2) {
      return { width: asInteger(sides[0]), height: asInteger(sides[1]) };
    }
  }

  return undefined;
}

/**
 * The answer a `dialog` gives, assembled from flat flags.
 *
 * The same unreachability {@link viewportFrom} exists for, and it survived the
 * pull request that fixed that one — recorded there as "known and deliberately
 * not fixed here", which is a reasonable thing to write once and a poor thing
 * to leave true.
 *
 * `validateAction` wants `response: { accept, promptText? }`, an object whose
 * first member is a **boolean**. A command line produces flat strings, so
 * `--response accept`, `--value accept` and `--accept true` all arrived as
 * something that is not an object and drew the identical refusal:
 *
 * > Answering a dialog says whether to accept it or dismiss it.
 *
 * Which is what the caller was trying to say. As with a resize, the message
 * describes the semantics and never the syntax, and no syntax existed.
 *
 * `--accept` and `--dismiss` are the two things a caller means, written as
 * the two words the refusal itself uses. `--prompt-text` carries what to type
 * before accepting. **Coercion only** — that text may not accompany a
 * dismissal, and that stays the operation's decision, on the ledger, rather
 * than being re-decided here.
 */
function responseFrom(args: Readonly<Record<string, unknown>>): unknown {
  const given = argument(args, 'response');
  if (given !== undefined && typeof given === 'object') {
    return given;
  }

  const promptText = argument(args, 'prompt_text', 'promptText');
  const accept = acceptFrom(args, given);
  if (accept === undefined) {
    return given;
  }

  return {
    accept,
    ...(typeof promptText === 'string' ? { promptText } : {}),
  };
}

/**
 * Whether the caller said accept or dismiss, across the spellings a person
 * reaches for. Anything else is left alone so the operation refuses it.
 */
function acceptFrom(args: Readonly<Record<string, unknown>>, given: unknown): boolean | undefined {
  const acceptFlag = argument(args, 'accept');
  const dismissFlag = argument(args, 'dismiss');

  // Both flags names opposite intentions, so neither is the answer. Resolving
  // them by which was read first hands the caller a decision it never made,
  // and about the one thing a dialog answer decides — the same reasoning that
  // refuses prompt text alongside a dismissal rather than picking one.
  //
  // **Nothing is refused here, deliberately.** This function coerces; the
  // operation decides. Yielding `undefined` for an unanswerable pair leaves
  // the assembled response without an `accept`, which the dialog operation
  // already refuses by name — so the rule stays spelled in one place and
  // arrives identically whichever route a caller came in on. Inventing a
  // second rule at this layer would make the same mistake refuse differently
  // depending on the transport.
  if (acceptFlag !== undefined && dismissFlag !== undefined) {
    return undefined;
  }

  if (acceptFlag !== undefined) {
    return acceptFlag === '' || acceptFlag === true || acceptFlag === 'true' ? true : undefined;
  }
  if (dismissFlag !== undefined) {
    return dismissFlag === '' || dismissFlag === true || dismissFlag === 'true' ? false : undefined;
  }
  const word = typeof given === 'string' ? given : argument(args, 'value');
  if (word === 'accept') return true;
  if (word === 'dismiss') return false;
  return undefined;
}

/**
 * The fields a `fill_form` fills, assembled from repeated flat pairs.
 *
 * Unreachable for the same reason and fixed the same way: the operation wants
 * an **array of objects**, and a command line has only strings.
 *
 * `--field ref=value` is the form, repeated once per field, because that is
 * what the operation is — a list of pairs — and because a caller already types
 * `--target` and `--value` for the single-field verbs. Only the first `=`
 * separates, so a value may contain one.
 *
 * **Coercion only.** The bound on how many fields a batch carries, and whether
 * a reference is a reference, stay inside the operation.
 */
function fieldsFrom(args: Readonly<Record<string, unknown>>): unknown {
  const given = argument(args, 'fields');
  if (given !== undefined && Array.isArray(given)) {
    return given;
  }

  const pairs = argument(args, 'field');
  const list: readonly unknown[] = Array.isArray(pairs)
    ? (pairs as readonly unknown[])
    : pairs === undefined
      ? []
      : [pairs];
  if (list.length === 0) {
    return given;
  }

  return list.map((pair) => {
    if (typeof pair !== 'string') {
      return pair;
    }
    const split = pair.indexOf('=');
    if (split < 0) {
      // No separator is not a pair. Handed on so the operation refuses it
      // and names which field, rather than being silently dropped here.
      return { ref: pair };
    }
    return { ref: pair.slice(0, split), value: pair.slice(split + 1) };
  });
}

/**
 * The media preferences an `emulate` sets, assembled from flat flags.
 *
 * The same unreachability as {@link viewportFrom}, and it went unreported for
 * longer because the refusal is otherwise a model of the kind this service is
 * proud of — it names its three options exactly the way `claim.browser_known`
 * names the browsers:
 *
 * > An emulate sets media preferences, so it names at least one of:
 * > colourScheme, reducedMotion, forcedColours.
 *
 * A caller reading that types `--colour-scheme dark` and is refused
 * identically, because the service wants them nested under `preferences` and
 * `parseArguments` cannot nest. So a good message pointed at a door that was
 * not there, and dark-mode review was as unreachable as the mobile breakpoint.
 *
 * The hyphenated spellings are what a terminal reads; `parseArguments`
 * normalises `--colour-scheme` to `colour_scheme`, and the service's own
 * camel-case names are accepted too so an in-process caller writing
 * `colourScheme` is understood. **Which values are legal is not decided
 * here** — the operation checks them against its table and refuses by name.
 */
function preferencesFrom(args: Readonly<Record<string, unknown>>): unknown {
  const given = argument(args, 'preferences');
  if (given !== undefined) {
    return given;
  }

  const named: Record<string, unknown> = {};
  for (const preference of MEDIA_PREFERENCE_SPELLINGS) {
    const value = argument(args, ...preference.spellings);
    if (value !== undefined) {
      named[preference.name] = value;
    }
  }

  return Object.keys(named).length === 0 ? undefined : named;
}

/**
 * Each media preference, and every spelling a caller might arrive with.
 *
 * The service's name first, then the terminal's — `parseArguments` turns
 * `--colour-scheme` into `colour_scheme`, so that is the spelling this file
 * actually receives from the command line. Both British and American
 * spellings of "colour" are read, because a caller who types the one this
 * service does not use should get a dark theme rather than a refusal that
 * looks like they named nothing at all.
 */
const MEDIA_PREFERENCE_SPELLINGS: readonly {
  readonly name: string;
  readonly spellings: readonly string[];
}[] = [
  {
    name: 'colourScheme',
    spellings: ['colourScheme', 'colour_scheme', 'colorScheme', 'color_scheme'],
  },
  { name: 'reducedMotion', spellings: ['reducedMotion', 'reduced_motion'] },
  {
    name: 'forcedColours',
    spellings: ['forcedColours', 'forced_colours', 'forcedColors', 'forced_colors'],
  },
];

/**
 * A whole number, from whatever a surface could carry.
 *
 * The command line has only strings, so `--width 390` arrives as `"390"` and
 * has to become `390` before the operation's guard can judge it. An
 * unparseable word becomes `NaN`, which that guard refuses by name — which is
 * the right refusal, and the reason nothing is validated here.
 */
function asInteger(value: unknown): unknown {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    return Number(value);
  }
  return value;
}

/**
 * The artefacts asked for, as a list.
 *
 * The tool surface takes an array; the command line can only produce a
 * string, so a comma-separated one is split. Which names are legal is the
 * operation's decision and is not checked here — an unknown name has to reach
 * the transaction to be refused there, on the ledger, rather than dropped.
 */
function artifactsFrom(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((word) => word.trim())
      .filter((word) => word.length > 0);
  }
  return value;
}

/**
 * `feedback` — the tenth operation, and the one with no arbitration handler.
 *
 * It takes no lease and touches no tab (§3.16), so there is nothing for the
 * arbitration runner to arbitrate; it validates and appends a row. That is
 * why it is not a {@link Broker} method and why this is the one branch above
 * that does not call one.
 *
 * The validation is `refuseSubmission`, which is the module that owns it —
 * the same function the surfaces would otherwise each have had to call, which
 * is exactly the duplication that puts a rule on one route and not another.
 */
async function submitFeedback(
  db: Database,
  args: Readonly<Record<string, unknown>>,
): Promise<Readonly<Record<string, unknown>>> {
  const rawRating = argument(args, 'rating');
  const rating =
    typeof rawRating === 'string' && /^\d+$/u.test(rawRating) ? Number(rawRating) : rawRating;
  const category = argument(args, 'category');
  const note = argument(args, 'note');

  const refusal = refuseSubmission({ rating, category, note });
  if (refusal !== undefined) {
    throw new BrokerError(refusal.rule, refusal.message);
  }

  // `refuseSubmission` has just established all three, but it returns a
  // refusal rather than a narrowed type, so the compiler does not know it.
  // These re-check rather than assert: a cast would be this file claiming a
  // fact, and if `refuseSubmission` ever stopped checking one of the three
  // the cast would carry the gap into the database while this throws.
  if (
    typeof rating !== 'number' ||
    typeof category !== 'string' ||
    !isFeedbackCategory(category) ||
    typeof note !== 'string'
  ) {
    throw new BrokerError(
      'feedback.validated',
      'The submission passed validation but is not the shape validation promises. This is a fault in this build rather than anything the caller did.',
    );
  }

  const sessionId = argument(args, 'session_id', 'sessionId');
  const leaseKey = argument(args, 'lease_key', 'leaseKey', 'key');

  // `leaseKeyHash` and not the key itself. `record.ts` states the rule and
  // states that the hashing "belongs to the service layer (row #10) and is
  // not built here" — so this is the layer that owes it, and supplying it is
  // what attaches a feedback row to the lease it was written about. Until
  // now the column was null on every row, which was the documented no-lease
  // path standing in for a capability that had nowhere to live.
  //
  // A key is hashed and discarded in the same expression; nothing downstream
  // of here holds the secret.
  const submission: FeedbackSubmission = {
    rating,
    category,
    note,
    ...(typeof sessionId === 'string' ? { sessionId } : {}),
    ...(typeof leaseKey === 'string' && leaseKey.length > 0
      ? { leaseKeyHash: hashKey(leaseKey) }
      : {}),
  };

  const recorded = await recordFeedback(db, submission);
  return { id: recorded.id, recorded: true };
}
