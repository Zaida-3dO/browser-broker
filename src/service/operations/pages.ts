import {
  recordTabCloseFailed,
  recordTabClosed,
  updateSweptTabs,
  type ArbitrationOutcome,
  type ArbitrationScope,
} from '../arbitration.ts';
import type {
  ActionRequest,
  BrowserId,
  BrowserSession,
  NavigationResult,
  ReadArtifact,
  TabHandle,
  ValidatedAction,
} from '../../browser/driver.ts';
// The attached kind's allow-list, asked here as well as at the session —
// a pure predicate on the request, with no browser anything, imported so
// the service door and the seam door consult **one** list rather than two
// that can drift.
import {
  actAttached,
  AttachedBrowserSession,
  evaluateAttached,
  hostOf,
  type AttachedActContext,
  type SavedLoginAnswer,
} from '../../browser/attached.ts';
import { openTicket, spendTicket, type UsedTickets } from '../../secrets/ticket.ts';
import { resolveActSites, type ActSiteInput } from '../../config/act-sites.ts';
import {
  decide as gateDecide,
  decideDownload as gateDecideDownload,
  decideEvaluate as gateDecideEvaluate,
  type GateRefusal,
} from '../../attach/gate.ts';
import { append, type EventKind } from '../events.ts';
import { claimIdForKey, extendLease, resolveLease, type ResolvedLease } from '../leases.ts';
import { resolveOwnedTabOrRefuse } from '../ownership.ts';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

import {
  disposeEvaluationResult,
  MAX_INLINE_RESULT_BYTES,
  validateCaptureMode,
  validateCaptureTier,
  resolveReadArtifacts,
  resolveReadWindow,
  resolveSnapshotFilter,
  validateAction,
  validateExpression,
  PageRefusal,
  validateDownloadTarget,
  validateNavigationTarget,
  ALLOWED_SCHEMES,
  validateNavigationWait,
} from '../pages.ts';
import { applyReadWindow, type WindowedText } from '../snapshot-window.ts';
import { recordTabOpened, reserveTab } from '../tabs.ts';
import type { PendingSeeds } from '../pending-seeds.ts';
import { seedRecord } from '../storage-seed.ts';
import { BrokerError } from '../../errors.ts';
// Not the environment module's *reading* — the single declared default for the
// download ceiling, shared so the handler's fallback and the declaration's
// fallback cannot drift.
import { DEFAULT_DOWNLOAD_MAX_BYTES } from '../../config/environment.ts';
import type { ArtifactStore } from '../../artifacts/store.ts';
import {
  downloadFileName,
  extensionForDownload,
  sanitiseLabel,
  stampFromInstant,
  withoutQuery,
} from '../../artifacts/names.ts';
import { takeCapture, type CaptureRequestOptions } from '../../capture/pipeline.ts';
import { describeReduction, type CaptureReduction, type CaptureTier } from '../../capture/tiers.ts';
import {
  capturesTakenBy,
  priorCaptureOfSameView,
  recordCapture,
  type CaptureRepeat,
} from '../capture-store.ts';
import { captureSource } from '../capture-seam.ts';
import { insertComparison } from '../comparison-store.ts';
import { runComparison, type ComparisonResult } from '../comparison.ts';
import { DEFAULT_DIFF_SETTINGS, type DiffSettings } from '../../diff/settings.ts';
import { readUploadFiles } from '../../uploads/resolve.ts';
import type { SecretResolver } from '../../secrets/resolver.ts';
import {
  receivedSecretNames,
  recordSecretsRequested,
  refuseEvaluateOnSecretTab,
  refuseSentinelIn,
  refuseUnresolvable,
  requestedSecretNames,
  secretScopeFor,
} from '../secrets.ts';

/**
 * The seven tab-addressed operations, joined to the arbitration transaction.
 *
 * ── What this module is, and what it deliberately is not ────────────────
 *
 * `src/service/pages.ts` is the guard layer: pure argument validation, no
 * store, no browser, and its own header calls that a boundary rather than a
 * coincidence. `src/service/ownership.ts` is the ownership guard, against the
 * store. `src/browser/driver.ts` is the seam a browser is driven through.
 * All three were built, tested and reviewed before this file existed, and
 * **none of them had a caller** — the surface named ten operations and three
 * were registered, so a caller could take a lease and then do nothing with
 * the tab it got.
 *
 * This module is that join and nothing else. It introduces no new rule, no
 * new refusal code and no new validation: every guard it applies is one of
 * those already written, called in the order the schema requires.
 *
 * ── The order, which is the whole design ────────────────────────────────
 *
 * `SCHEMA.md` §2.4b is unambiguous and it is what shapes every handler here:
 *
 * > **Never do browser I/O inside the arbitration transaction.** The
 * > transaction reclaims capacity and decides; browser work happens after
 * > the commit.
 *
 * So each handler does exactly this, and in this order:
 *
 * 1. **Resolve the lease from the key, which also renews it.** Every keyed
 *    call extends the lease it names (§2.5, row #14) — a caller driving a
 *    tab is a caller who is plainly still there, and making that renew is
 *    what stops an active session losing its lease mid-task.
 * 2. **Validate the arguments**, with the pure validators. A refusal here
 *    happens before anything is written and before any tab is resolved.
 * 3. **Resolve the tab against the lease**, which refuses identically for
 *    unknown, unowned and not-open (§7.1).
 * 4. **Write what the store must record**, on `scope.db`, inside the
 *    transaction.
 * 5. **Return the browser work in `afterCommit`.** Not called here — the
 *    runner calls it after the commit, outside every transaction.
 *
 * ── Why the session arrives as a function rather than a handle ──────────
 *
 * A handler is handed no driver, and it must not be able to acquire one:
 * `ArbitrationScope` carries none, and that is what makes
 * `arbitration.no_browser_io` true by construction rather than by
 * discipline. The session is therefore supplied **on the input**, by the
 * caller that owns the browser connection, exactly as `closeTab` is supplied
 * on `BrokerOptions` — and it is only ever read inside an `afterCommit`
 * closure, never in the body of a handler.
 *
 * **A handler with no session still decides, still writes, and still
 * refuses.** It simply has no browser work to hand back, which is the same
 * documented consequence as omitting `closeTab`: the decision stands and the
 * page is not driven. That is what makes every guard in this file testable
 * without a browser, and it is why the tests for the refusals need no
 * driver at all.
 */

/**
 * How a handler reaches the browser, after the commit.
 *
 * A function returning a session rather than a session, so that a caller
 * which has not connected yet is not forced to connect in order to be
 * refused. It is invoked inside `afterCommit` and nowhere else.
 *
 * ── Why it is asked which browser, and why the handler is what asks ─────
 *
 * There are exactly two browsers and they are not interchangeable: one is
 * headed and signed in, the other headless and ephemeral (§1.2). A tab lives
 * in one of them, and **which one is a fact about the tab's row**, resolved
 * inside the transaction by `resolveOwnedTabOrRefuse` against the lease that
 * owns it. So the handler is the thing that knows, and it says so on the call
 * rather than the provider guessing or defaulting.
 *
 * A zero-argument source would have to pick a browser some other way, and
 * every way of picking is wrong: a default sends work for a signed-in page to
 * the browser that is signed in to nothing, and *"whichever is already
 * running"* makes the answer depend on what some earlier caller happened to
 * need.
 */
export type SessionSource = (browser: BrowserId) => BrowserSession | Promise<BrowserSession>;

/** What every tab-addressed operation carries. */
export interface TabOperationInput {
  readonly key: string;
  readonly tabId: string;
  /**
   * The browser connection, supplied by the caller that owns one.
   *
   * **Optional, and omitting it means the page is not driven** — the
   * documented consequence rather than a gap, and the same trade
   * `BrokerOptions.closeTab` makes. The lease is still renewed, the
   * arguments are still validated, ownership is still enforced and the
   * ledger still records the call.
   */
  readonly session?: SessionSource;
  /**
   * Seeds waiting to be written into this tab before it is first navigated
   * (§3.2, row #65).
   *
   * **Optional and supplied by the caller that owns the process**, exactly as
   * {@link TabOperationInput.session} is: a build with no browser has no page
   * to seed, and every guard here is testable without one. Omitting it means
   * nothing is seeded and nothing claims to have been — the ledger records
   * what was written, so silence here is silence there.
   *
   * See `pending-seeds.ts` for why the entries are held in memory rather than
   * in the store, and what that costs.
   */
  readonly pendingSeeds?: PendingSeeds;
  /**
   * How a secret's name becomes its value (§3.8a), or **undefined when no
   * operator has configured a resolver** — in which case an action carrying a
   * sentinel refuses before anything is written.
   *
   * Handed in from the environment snapshot, like {@link ActInput.uploadRoot},
   * so the refusal is provable without a process environment. Every
   * tab-addressed operation carries it because every one of them may be
   * reading from a tab that has received a secret, and scrubbing needs the
   * values back.
   */
  readonly secretResolver?: SecretResolver | undefined;
}

/**
 * What every tab-addressed operation reports back, before its own payload.
 *
 * `tabId` is the opaque identifier and **never the driver's name for the
 * page**. `tabs.ts` warns that the column is right there and SQL is not
 * type-checked; the defence is that surfacing it would have to be written in
 * a file that is not that one, and this is such a file, so it is worth being
 * explicit: nothing here reads `driverTabId` into a result.
 */
export interface TabOperationResult {
  readonly claimId: string;
  readonly tabId: string;
  /** The expiry **after** this call extended it. */
  readonly expiresAt: string;
  /**
   * Whether a browser was actually reached, or the page half was a no-op.
   *
   * ── Why this field exists, stated as the thing that happened ────────────
   *
   * This module's header already said it plainly — "a handler with no session
   * still decides, still writes, and still refuses; it simply has no browser
   * work to hand back" — and that remained true and remained *invisible*. A
   * caller driving the shipped binary against a build with no session source
   * got this, over real pipes:
   *
   * ```
   * browser_read     -> {"outcome":"accepted","value":{…,"artifacts":["snapshot"]}}
   * browser_capture  -> {"outcome":"accepted","value":{…,"fullPage":false}}
   * ```
   *
   * …while `SELECT count(*) FROM captures` was **0**. `read` named an
   * artifact nobody collected, `capture` reported an image that does not
   * exist, and the only place the truth was written down was a source comment
   * in `runtime.ts`. `accepted` reads as success, so a caller scripting
   * against this reasonably concluded the page had moved.
   *
   * That is the inverse of the house rule. `refusals.ts` opens on §7's "a
   * rule that never refuses anything protects nothing, so the refusals are
   * the specification", and the whole taxonomy exists so that a no arrives
   * carrying its reason. Silence dressed as acceptance is the same defect
   * pointed the other way: a ledger asserting a fact that did not happen.
   *
   * ── Why a field on the accepted result, and not a refusal ───────────────
   *
   * A refusal here would be **a second lie in the opposite direction.** The
   * arbitration half of the call genuinely happened and is genuinely durable:
   * capacity was taken, the lease was resolved and renewed (§2.5), ownership
   * was enforced (§7.1), and a row went into the ledger. §5.6 already fixes
   * the meaning of the outcomes — a refusal is a call that "does not happen"
   * — so reporting one would tell a caller to retry a decision that is
   * already committed and already extended its lease. Two of the refusal
   * table's own constraints point the same way: it refuses to carry a code
   * the build cannot raise, and `retryable` would have no honest value here.
   *
   * So the outcome stays `accepted`, because the operation was accepted, and
   * the result says what was and was not done with it. The name is negative
   * (`pageDriven: false`) rather than positive so that the surprising state
   * is the one that has to be spelled out.
   *
   * ── Why it is on the shared base rather than on each verb ───────────────
   *
   * All seven tab-addressed results extend this interface, so declaring it
   * here is what makes it impossible to answer honestly on six verbs and
   * silently on the seventh. The value comes from {@link afterCommitWork},
   * which is the
   * one place in the service that knows whether a session was supplied — the
   * knowledge and the reporting of it are therefore the same expression, and
   * cannot drift apart.
   */
  readonly pageDriven: boolean;

  /**
   * Why the page was not driven, present only when it was not.
   *
   * ── Why the fact alone was not enough ───────────────────────────────────
   *
   * `pageDriven: false` tells a caller that its call did not reach the page.
   * It does not tell it whether that is worth retrying, and the causes want
   * opposite responses: a browser that will not launch is not the caller's to
   * fix, while **a reference naming nothing on the page is fixed by
   * reading the page again** — which a caller can do by itself, immediately,
   * without a person.
   *
   * Absent on success rather than empty, so the field's presence is itself
   * the signal and there is no "" to mistake for a reason nobody gave.
   */
  readonly notDrivenReason?: string | undefined;
}

/**
 * Steps 1 to 3, which are identical for all seven and therefore written once.
 *
 * Written as one function rather than copied into each handler because the
 * order is the rule: a handler that validated before renewing, or resolved
 * the tab before validating, would refuse in a different order than every
 * other operation, and the difference would be invisible until a caller
 * depended on it.
 */
function admit(
  scope: ArbitrationScope,
  input: TabOperationInput,
  kind: EventKind,
): {
  readonly lease: ResolvedLease;
  readonly tab: {
    readonly tabId: string;
    readonly browserId: string;
    readonly driverTabId: string | null;
  };
  readonly expiresAt: string;
} {
  const { db, adapter, swept } = scope;

  const lease = resolveLease(db, input.key, {
    adapter,
    kind: 'claim_renewed',
    recordRefusal: scope.recordRefusal,
  });
  const expiresAt = extendLease(db, lease, { adapter, now: swept.sweptAt });
  const tab = resolveOwnedTabOrRefuse(db, lease, input.tabId, {
    adapter,
    kind,
    recordRefusal: scope.recordRefusal,
  });

  return { lease, tab, expiresAt };
}

/** The row a tab operation resolved, as `admit` hands it back. */
interface ResolvedTab {
  readonly tabId: string;
  readonly browserId: string;
  readonly driverTabId: string | null;
}

/**
 * The attached kind's service-layer door (§13n, §7.1).
 *
 * Every attached rule except the claim's seed also has a door in the
 * session, and the session's refusals fire **inside the after-commit
 * closure** — a placement that decides what they can be. By then the
 * operation has been decided and appended to the ledger as `allow`, and
 * `pageFor` may already have opened a tab in a person's window before the
 * session refuses — so a `browser_act click` on an attached lease answers
 * `accepted` with `pageDriven: false`, `broker events` shows the click as
 * allowed, and the refusal survives only as text in `notDrivenReason`.
 * A rule that decides an operation lives in the service
 * layer (CLAUDE.md; and §3.4/S1 mean a refusal **on the wire**), so the
 * breach is refused here: ledger `deny`, no `allow` row, no work scheduled,
 * no tab opened. The session keeps its own door — the seam's rule is that
 * the refusal and the absence of the side effect are one fact, and with a
 * second door the rule can only be moved by editing both files.
 *
 * **The mask half stays behind the second door, and it can**: a capture
 * mask is derived from secret values a call against an attached lease can
 * never have produced — the first door refuses the secret before any value
 * resolves, so there is nothing left for a mask to hide.
 */
function browserKind(scope: ArbitrationScope, browserId: string): string | undefined {
  return scope.db
    .prepare<{ id: string }, { kind: string }>('SELECT kind FROM browsers WHERE id = @id')
    .get({ id: browserId })?.kind;
}

/**
 * The refusal names `src/attach/gate.ts` can answer with — the set whose
 * session-door refusals get their own `deny` row in {@link afterCommitWork}.
 * `read_only`'s half that only the page can know (the focus gate) was the
 * original single member; the rest arrived with the act fence, and pinning
 * the whole set here means a new gate verdict that does not land in it is a
 * visible omission, not a silently unrecorded refusal.
 */
const GATE_DENIAL_RULES: ReadonlySet<GateRefusal> = new Set<GateRefusal>([
  'attached.read_only',
  'attached.act_site_off_list',
  'attached.field_forbidden',
  'attached.needs_owner',
  'attached.needs_approval',
  'attached.approval_declined',
  'attached.approval_expired',
  'attached.act_repeat',
  'attached.grant_invalid',
  'attached.no_grant',
  'attached.no_evaluate',
  'attached.key_unparseable',
]);

/**
 * Refuse an attached breach **as the calling operation's own denial**: one
 * `deny` row through `recordRefusal` — which survives the rollback the
 * throw causes, and is the only row the call writes — then throw, before
 * any `allow` row is appended and before any after-commit work exists. The
 * same shape `decideEvaluate` uses for `evaluate.secret_tab`.
 */
function refuseAttachedOperation(
  scope: ArbitrationScope,
  lease: ResolvedLease,
  tab: ResolvedTab,
  kind: EventKind,
  guard: string,
  message: string,
  detail: Readonly<Record<string, unknown>>,
): never {
  scope.recordRefusal({
    kind,
    outcome: 'deny',
    guard,
    adapter: scope.adapter,
    claimId: lease.claimId,
    tabId: tab.tabId,
    sessionId: lease.sessionId,
    browserId: tab.browserId,
    detail,
  });
  throw new PageRefusal(guard, message, detail);
}

/**
 * Get the page this tab names, opening it if it has never been opened.
 *
 * ── Why the page is opened here rather than when the lease was granted ──
 *
 * Granting a lease reserves a tab **row** — `opening`, with no driver name,
 * because §1.4 requires a tab to carry a driver name only once a page
 * genuinely exists. Nothing about granting capacity requires a page to exist
 * yet, and it would be the wrong moment to make one: the grant happens inside
 * the arbitration transaction, and opening a page there is precisely the
 * browser I/O §2.4b forbids.
 *
 * So the page is opened the first time somebody actually addresses the tab,
 * after that call's commit, by the caller that has the browser connection.
 * That is also the only moment at which a session is guaranteed to be
 * available: capacity can be granted to a caller that has not connected to
 * anything, and refusing to grant it until one had would make the queue
 * depend on the caller's own connection state.
 *
 * **The driver name is written on its own statement, outside the arbitration
 * transaction that has already committed.** It is a single-row update against
 * a row nobody else can address — the tab belongs to one lease, and this runs
 * only for the caller holding that lease's key.
 */
async function pageFor(
  scope: ArbitrationScope,
  session: BrowserSession,
  tab: ResolvedTab,
  input: TabOperationInput,
  claimId: string,
): Promise<TabHandle> {
  if (tab.driverTabId !== null) {
    return { browser: tab.browserId, driverTabId: tab.driverTabId };
  }

  const opened = await session.openTab();
  recordTabOpened(scope.db, tab.tabId, opened.driverTabId);

  // ── The seed, here and nowhere else (§3.2, row #65) ───────────────────
  //
  // **This is the only moment that satisfies "before the tab's first
  // navigation".** The page has just been created and no caller has
  // addressed it yet — the verb that triggered this open has not run its own
  // work, because `pageFor` is awaited first. A seed written any later would
  // be written after the load it exists to precede, which is the whole
  // feature; a seed written any earlier has no page to write into.
  //
  // It is also correctly outside the arbitration transaction: this runs
  // inside an after-commit closure (§2.4b), which is why `openTab` above is
  // allowed to be here at all.
  await applyPendingSeed(scope, session, opened, tab, input, claimId);
  return opened;
}

/**
 * Write a granted lease's seed into its brand-new page, and record what was
 * actually written.
 *
 * ── Why the ledger row is written here rather than at claim time ────────
 *
 * The claim appends a `storage_seeded` row saying a seed was **requested**,
 * which is the whole of what is true at that point: the claim is decided
 * inside the arbitration transaction, and §2.4b keeps browser work outside
 * it, so the tab is a row with no page behind it. This row says what was
 * **applied**, and the distinction is the point: §3.2 wants *"which leases
 * started life already holding a credential"* answerable, and a request is
 * not an answer to that. A ledger that recorded the ask and not the act
 * overstates, and a security question answered by an overstatement is read as
 * an all-clear.
 *
 * **Origins and keys, never values**, through `seedRecord` — the same
 * structural redaction the claim's row uses, so neither call site can leak a
 * value by being written carelessly.
 *
 * ── A seed that fails is a seed that is not recorded ────────────────────
 *
 * The throw propagates. It is not caught here, and that is deliberate: the
 * caller is `pageFor`, inside the after-commit closure `afterCommitWork`
 * built, whose `catch` records the reason and rethrows for the runner to
 * swallow (§2.4b). So a browser that refuses the write leaves the lease real,
 * the decision committed, `pageDriven: false`, a reason the caller can read —
 * **and no `applied` row**, because the row is written after the write
 * returns. A caller told its page was not driven has been told its seed did
 * not land.
 */
async function applyPendingSeed(
  scope: ArbitrationScope,
  session: BrowserSession,
  page: TabHandle,
  tab: ResolvedTab,
  input: TabOperationInput,
  claimId: string,
): Promise<void> {
  const entries = input.pendingSeeds?.take(claimId) ?? [];
  if (entries.length === 0) {
    return;
  }

  // **The driver seam, with the entries as data.** `seedStorage` takes a list
  // of origin/area/key/string — there is no position in that signature in
  // which a caller's bytes could be read as a program, which is the entire
  // safety argument for this feature. Nothing here builds an init script, a
  // template or any other source text out of an entry, and doing so would
  // rebuild the interpreting position §3.2 exists to avoid.
  await session.seedStorage(page, entries);

  append(scope.db, {
    kind: 'storage_seeded',
    outcome: 'allow',
    adapter: scope.adapter,
    claimId,
    tabId: tab.tabId,
    browserId: tab.browserId,
    detail: { entries: seedRecord(entries), seed: 'applied' },
  });
}

/**
 * What a scheduled piece of browser work reports about itself.
 *
 * `pageDriven` is a **getter, not a boolean**, and that is the whole of this
 * type's reason to exist — see {@link afterCommitWork}.
 */
interface ScheduledWork {
  readonly afterCommit: readonly (() => Promise<void>)[];
  /** Whether a browser was genuinely reached. Read **after** the work ran. */
  readonly pageDriven: boolean;
  /**
   * Why it was not, when it was not. A getter for the same reason
   * `pageDriven` is one, and `undefined` whenever the work succeeded — so
   * the field is never a stale explanation attached to a call that worked.
   */
  readonly notDrivenReason: string | undefined;
}

/**
 * Schedule one piece of browser work, if the caller brought a browser.
 *
 * **Returns the fact alongside the work, because this is the only place that
 * knows it.** Handing `pageDriven` back next to `afterCommit` means the report
 * and the reality are computed once, from the same place, and no handler can
 * spell the answer differently from the work it scheduled.
 *
 * ── Why this is a getter and not a plain boolean ────────────────────────
 *
 * It used to answer `input.session === undefined`, which was exactly right
 * while nothing ever supplied a session: with no session there is no browser,
 * and `false` was a fact at the moment it was computed.
 *
 * **The moment a session is supplied, that same expression becomes a
 * prediction rather than a fact** — and predicting `true` before the browser
 * has been touched reintroduces the precise defect this field was added to
 * remove, only harder to see. Every failure in after-commit work is swallowed
 * by design (§2.4b), so a browser that is not installed, refuses to launch,
 * loses the launch race, or dies mid-operation produces **no error anywhere a
 * caller can see it**. A caller would be told `accepted` with `pageDriven:
 * true` for a navigation that never happened. That is the same lie as the
 * capture that wrote no row, told with more confidence.
 *
 * So the answer is not settled until the work has either run or failed. The
 * runner awaits every after-commit action **before** the value is returned
 * (`store/transaction.ts`), so by the time any caller can read this field the
 * work is over — and the field reads a flag the work itself set.
 *
 * **Report and reality are still one expression**, which was the property
 * worth keeping: `driven` is written in exactly one place, the last statement
 * of the closure that does the driving. It cannot be set by a handler, it
 * cannot be set on a path that skipped the work, and it cannot be set by the
 * failure path, because the throw happens first.
 *
 * ── Every failure is still swallowed, and now it is also reported ───────
 *
 * The swallowing is unchanged and required: the transaction has committed, the
 * decision stands, capacity was taken, and a driver that will not answer
 * cannot be allowed to unmake it. What the swallowing does not do is tell the
 * caller the page moved. It gets `accepted` — because the arbitration half
 * genuinely happened and is genuinely durable — carrying `pageDriven: false`,
 * which is the honest description of *your lease is real and your page is
 * not*. What it costs is visible in the store rather than hidden: a tab whose
 * page could not be opened keeps its `opening` row and no driver name.
 */
function afterCommitWork(
  scope: ArbitrationScope,
  input: TabOperationInput,
  tab: ResolvedTab,
  work: (session: BrowserSession, page: TabHandle) => Promise<unknown>,
  claimId: string,
  /**
   * Set by the one verb whose session can refuse an *allowed* call on an
   * attached browser at execution time — `act`'s press gate. See the
   * comment in the `catch` for what this writes and why the `allow` row
   * above it stays.
   */
  attachedDenial?: {
    kind: EventKind;
    sessionId: string;
    detail: Readonly<Record<string, unknown>>;
  },
): ScheduledWork {
  const source = input.session;
  if (source === undefined) {
    return {
      afterCommit: [],
      pageDriven: false,
      notDrivenReason:
        'This build has no browser to drive: the call was decided, recorded and its lease renewed, but no page was touched.',
    };
  }

  // The one mutable cell, written by the one statement below and read by the
  // getter. Not exposed: a handler receives the getter and never this.
  let driven = false;

  // ── Why the failure's reason is kept, and not only the fact of it ───────
  //
  // `pageDriven: false` is honest and it is **not actionable**: it says the
  // page did not move and says nothing about whether the caller can do
  // anything about that. The causes want opposite responses — a browser that
  // will not launch is not the caller's to fix, while a stale element
  // reference is fixed by reading the page again, which is a thing a caller
  // can do unattended and immediately.
  //
  // The failure is still swallowed (§2.4b) and the outcome is still
  // `accepted`, both for the reasons above; what changes is that the reason
  // travels with the report instead of dying in the runner's empty `catch`.
  // A refusal's `rule` is carried when there is one, because that is the
  // half a caller can branch on without matching on English.
  let notDrivenReason: string | undefined;

  return {
    afterCommit: [
      async () => {
        try {
          const session = await source(tab.browserId);
          await work(session, await pageFor(scope, session, tab, input, claimId));
          // **Last, deliberately.** Anything above this that throws leaves the
          // flag false, which is what makes a browser failing mid-operation
          // report as the page not having been driven rather than as success.
          driven = true;
        } catch (error) {
          // Recorded, then **rethrown unchanged**. The runner's swallow is
          // what keeps a committed decision from being unmade by a browser
          // that will not answer, and catching here without rethrowing would
          // quietly take that path over — including for the callers of this
          // helper that are not about references at all.
          notDrivenReason =
            error instanceof BrokerError
              ? `${error.rule}: ${error.message}`
              : error instanceof Error
                ? error.message
                : String(error);
          // ── A session-layer refusal of an allowed call gets its own row ──
          //
          // The `allow` row this call committed is the **decision**, and it
          // stays true: the lease is real, the verb was allowed, the caller
          // keeps both. What refused is a fact only the page could know at
          // execution time — §7.1 `attached.read_only`'s press gate asking
          // what holds focus — and a decision cannot be retroactively
          // un-made. But a ledger that shows the press as allowed and
          // nothing else makes the refusal invisible to `broker events`,
          // which is half the reason the door work exists. So the refusal
          // writes its own `deny` row: `append` on the store's own
          // connection, outside the (already committed) transaction, the
          // way the claim gate appends its pre-transaction refusal and
          // {@link applyPendingSeed} appends after its write. The wire
          // keeps `pageDriven: false` with the reason in `notDrivenReason`
          // — the split is stated in §7.1 beside the rows that show it.
          if (
            attachedDenial !== undefined &&
            error instanceof BrokerError &&
            GATE_DENIAL_RULES.has(error.rule as GateRefusal)
          ) {
            append(scope.db, {
              kind: attachedDenial.kind,
              outcome: 'deny',
              guard: error.rule,
              adapter: scope.adapter,
              claimId,
              tabId: tab.tabId,
              sessionId: attachedDenial.sessionId,
              browserId: tab.browserId,
              detail: attachedDenial.detail,
            });
          }
          throw error;
        }
      },
    ],
    get pageDriven() {
      return driven;
    },
    get notDrivenReason() {
      return notDrivenReason;
    },
  };
}

/**
 * Attach the scheduled work's live answer to a result that carries everything
 * else.
 *
 * ── Why a helper and not `pageDriven: work.pageDriven` at each site ─────
 *
 * That spelling **reads the getter immediately** and copies the boolean into
 * the object, which puts the answer back where it was: decided before the
 * browser was touched. The bug would be invisible — the property is there, it
 * is the right name, it holds a value from the right place — and it would
 * report `true` for every failed navigation.
 *
 * Composing the getter through instead means the seven results share one
 * definition of the field, so it cannot hold on six verbs and be a stale copy
 * on the seventh. That is the same reason {@link TabOperationResult} declares it
 * on the shared base rather than on each verb.
 */
function withPageDriven<T>(
  value: T,
  work: ScheduledWork,
): T & { readonly pageDriven: boolean; readonly notDrivenReason: string | undefined } {
  const withFlag = Object.defineProperty(value as T & { pageDriven: boolean }, 'pageDriven', {
    get: () => work.pageDriven,
    enumerable: true,
  });

  // Composed through the same way and for the same reason: read eagerly it
  // would always be `undefined`, because nothing has run yet.
  return Object.defineProperty(
    withFlag as T & { pageDriven: boolean; notDrivenReason: string | undefined },
    'notDrivenReason',
    {
      get: () => work.notDrivenReason,
      enumerable: true,
    },
  );
}

export interface NavigateInput extends TabOperationInput {
  readonly url: unknown;
  /**
   * How long the navigation may take, in milliseconds. Optional; omitting it
   * leaves the browser library's own default in force.
   *
   * `unknown` for the same reason `url` is: the adapters coerce, and every
   * rule that decides whether a value is acceptable lives here, so a shape
   * this operation would refuse cannot be smuggled past it by a transport
   * that types the field more narrowly than it can prove.
   */
  readonly waitMs?: unknown;
}

export interface NavigateResult extends TabOperationResult {
  /**
   * Where the tab actually ended up — the address **after redirects**, not
   * the one that was asked for.
   *
   * ── Why this is the final address and not the accepted one ──────────────
   *
   * Reporting the request here — the address straight off
   * `validateNavigationTarget` — is wrong in a way that can only be seen from
   * outside. A caller driving the shipped binary over real pipes sees this:
   *
   * ```
   * browser_navigate {url: "https://<host>/redirect/3"}
   *   -> {"outcome":"accepted","value":{…,"url":"https://<host>/redirect/3"}}
   * browser_evaluate {expression: "location.href"}
   *   -> "https://<host>/get"
   * ```
   *
   * The tab was somewhere else, and on a cross-origin redirect it was on a
   * different site entirely. **A non-redirecting address reported correctly**,
   * which is what kept it hidden: the field is only wrong when it carries
   * information, and it agrees with the request in every case where nobody
   * needs it to.
   *
   * That is worse than a refusal and worse than an absent field, because it
   * manufactures evidence. A reviewer asked to check "did this send me to
   * /login?" reads this field, sees the address they typed, and concludes no
   * redirect happened — with `pageDriven: true` sitting beside it looking like
   * corroboration. Auth, locale, canonical-slug and trailing-slash redirects
   * are all things a caller is specifically asked to verify, and this is the
   * obvious field to verify them with.
   *
   * The driver had the right answer the whole time — {@link
   * NavigationResult.url} is `page.url()` read after the load settles — and
   * this handler was discarding it. So this is a getter, for the reason every
   * other after-commit field here is one: the browser has not moved yet when
   * the value object is built. See {@link withPageDriven}.
   *
   * **Falls back to the requested address** when the page was never driven —
   * a build with no browser, or a navigation that threw. Reporting the
   * request is honest there because nothing redirected: `pageDriven: false`
   * and `notDrivenReason` are what say the page did not move, and this field
   * does not restate it.
   */
  readonly url: string;

  /**
   * The page's title once it arrived, absent when no browser was driven.
   *
   * Advertised by the tool description and never returned — the driver
   * collects it, this handler dropped it on the floor with the URL. Absent
   * rather than empty-string on the not-driven path, because a page with no
   * title genuinely reports `''` and the two must stay distinguishable.
   */
  readonly title?: string | undefined;

  /**
   * The HTTP status of the navigation, absent when no browser was driven and
   * **null when the navigation produced no response to have a status from** —
   * the ordinary case for an address the browser satisfies without a request,
   * such as `about:blank`.
   */
  readonly status?: number | null | undefined;
}

/**
 * `navigate` (§3.5) — point an owned tab at an address.
 *
 * The address is checked against the scheme allowlist before anything is
 * written, so a refused scheme leaves no trace but the refusal row.
 *
 * The wait is checked after the lease has been resolved rather than before,
 * because what bounds it is that lease's own promised lifetime. It leaves the
 * same absence behind: a refusal rolls the transaction back, taking the
 * renewal with it, so the tab is never asked to go anywhere.
 */
export function decideNavigate(
  scope: ArbitrationScope,
  input: NavigateInput,
): ArbitrationOutcome<NavigateResult> {
  const url = validateNavigationTarget(input.url);
  refuseSentinelIn(url, 'navigate.secret_placement', 'a navigation address');
  const { lease, tab, expiresAt } = admit(scope, input, 'navigate');
  // Bounded by **this lease's own promised lifetime**, read off the row
  // `admit` just renewed rather than from a settings snapshot. That is the
  // same source every duration these handlers report comes from, and for the
  // same reason: a renewal extends by the duration the caller was already
  // told about, so a ceiling taken from the environment could differ from the
  // lease the caller is actually holding.
  const waitMs = validateNavigationWait(input.waitMs, lease.ttlSeconds);

  append(scope.db, {
    kind: 'navigate',
    outcome: 'allow',
    adapter: scope.adapter,
    claimId: lease.claimId,
    tabId: tab.tabId,
    sessionId: lease.sessionId,
    browserId: tab.browserId,
    // The wait is on the row when the caller asked for one, because the ledger
    // is what answers *"what was this call actually given"* long after the
    // call — and an argument that is invisible in the record is one nobody can
    // check was honoured.
    detail: { url, ...(waitMs === undefined ? {} : { waitMs }) },
  });

  // Where the page actually ended up, filled by the after-commit closure
  // below. Undefined until the browser has answered — and permanently so on a
  // build with no browser, which is what the getters' fallbacks are for.
  let arrived: NavigationResult | undefined;
  const secrets = secretScopeFor(
    input.secretResolver,
    receivedSecretNames(scope.db, tab.tabId),
    [],
    {
      db: scope.db,
      adapter: scope.adapter,
      claimId: lease.claimId,
      tabId: tab.tabId,
      sessionId: lease.sessionId,
      browserId: tab.browserId,
    },
  );

  const work = afterCommitWork(
    scope,
    input,
    tab,
    async (session, page) => {
      // **The driver's answer is kept, not discarded.** It reports
      // `page.url()` read after the load settles, plus the title and status,
      // and this assignment is the whole of the redirect fix: the value was
      // always available here and was being thrown away.
      arrived = await session.navigate(page, url, waitMs, secrets);
      // **Record the arrival, not the request.** This is the fact the
      // attached act fence reads at a later call's decide step, and the
      // difference is the redirect: a requested address is what the caller
      // meant, the arrived address is what the browser is actually showing,
      // and a site fence that consulted the caller's intent would fence a
      // page that had been carried somewhere else. Written outside the
      // (already committed) transaction, single-row, the way the driver
      // name above is — and left untouched if the navigation failed,
      // because a failed navigation has not moved anybody.
      scope.db
        .prepare<{ url: string; id: string }, void>(
          'UPDATE tabs SET last_url = @url WHERE id = @id',
        )
        .run({ url: arrived.url, id: tab.tabId });
    },
    lease.claimId,
  );
  return {
    value: withPageDriven(
      {
        claimId: lease.claimId,
        tabId: tab.tabId,
        expiresAt,
        // Getters, for the reason `pageDriven` is one — see
        // {@link withPageDriven}. Read eagerly they would always report the
        // request and no title, because nothing has run yet. That eager read
        // is precisely the defect this fix removes, so spelling these as
        // plain properties would restore it while looking correct.
        get url() {
          return arrived?.url ?? url;
        },
        get title() {
          return arrived?.title;
        },
        get status() {
          return arrived?.status;
        },
      },
      work,
    ),
    afterCommit: work.afterCommit,
  };
}

export interface ActInput extends TabOperationInput {
  readonly request: unknown;
  /**
   * Where `upload` may read files from, or **undefined when no operator has
   * configured one** — in which case `upload` refuses and reads nothing.
   *
   * Handed in rather than read from the environment here, for the reason
   * `broker.ts` gives about the arbitration settings: a second snapshot taken
   * at a different instant would let two rules inside one operation see two
   * configurations. It is also what makes the refusal testable without a
   * process environment — a test proving that an unconfigured root refuses
   * must not depend on what happens to be set on the machine running it.
   *
   * Every other verb ignores it. That is the same arrangement `artifacts` has,
   * and it is preferable to a separate input type per verb.
   */
  readonly uploadRoot?: string | undefined;
  /**
   * The act-site list (`BROKER_ATTACHED_ACT_SITES` and the hosts of its file),
   * handed in rather than read, as {@link uploadRoot} is — as a **source**,
   * asked once at this door and again by the session at its own, so an edit
   * to the file reaches the next call. A fixed array is a source that never
   * changes.
   */
  readonly attachedActSites?: ActSiteInput;
  /**
   * An owner grant carried by an operator-side retry. Opaque to this layer:
   * it is passed to the attached session untouched, never logged, never put
   * in any ledger row, and never quoted back in a refusal.
   */
  readonly ownerGrant?: string;
}

export interface ActResult extends TabOperationResult {
  /** Which action was accepted, for a caller that sent it loosely typed. */
  readonly action: ActionRequest['action'];

  /**
   * How far an `emulate` reaches, present on every `emulate` and on nothing
   * else.
   *
   * ── The failure this field exists to stop ───────────────────────────────
   *
   * A media preference is set through CDP's `Emulation.setEmulatedMedia`,
   * which is an **override scoped to the connection that issued it**. The
   * service is daemonless (§1.0) — spawned by its caller, serving that
   * session, exiting with it — so a command-line invocation opens its own
   * connection, sets the preference, and drops it on the way out. The tab
   * survives, the page survives, and the binding does not.
   *
   * That produced a real and expensive failure: a reviewer set
   * `--colour-scheme dark`, captured from a **separate invocation**, got a
   * light page, and filed a high-severity bug against an application that had
   * done nothing wrong. The report had to be withdrawn. **The harm was
   * manufactured evidence, and its cause was silence** — the call reported
   * `accepted` with `pageDriven: true`, both of which are true, and nothing
   * anywhere said how long the effect would last.
   *
   * ── Why an advisory field, and not a refusal or a corrected flag ────────
   *
   * `pageDriven` is not the field that is wrong. It means "whether a browser
   * was genuinely reached" — see {@link TabOperationResult.pageDriven} — and a
   * browser *was* reached, and `emulateMedia` *did* take effect for that
   * connection's life. Answering `false` would misreport a different thing.
   *
   * A refusal would be wrong for the same reason it is wrong on `pageDriven`:
   * the call happened, and on the surface where one connection spans several
   * calls the verb works exactly as documented. Refusing it there to fix a
   * different surface removes a capability §3.8 measured as absent rather
   * than awkward.
   *
   * So this follows `pageDriven`'s own stated design — **the surprising state
   * is the one that has to be spelled out**, in a field present only when the
   * surprise applies. It is unconditional on `emulate` rather than conditional
   * on the surface, because the service cannot tell from inside one call
   * whether the caller's *next* call will share this connection.
   *
   * ── Why it names the working path ──────────────────────────────────────
   *
   * A caveat that only states a limitation leaves a reader stuck, and this
   * project's rule is that a no arrives carrying its alternative
   * (`refusals.ts`, §7). Both working paths are real and neither is a
   * workaround: emulate and capture within one invocation, or use the tool
   * surface, where one connection spans the calls.
   */
  readonly emulationScope?: string | undefined;
}

/**
 * What an `emulate` result says about how long its effect lasts.
 *
 * A constant rather than an inline literal so there is one place to reword it.
 *
 * **What the tests hold it to is the meaning, not the wording.** They match the
 * parts that have to survive a rewrite — that the effect is scoped to the
 * connection, and that a path which works is named — rather than the sentence
 * itself. Equality against the whole string would break on every harmless
 * rewording while proving less: a note can keep every word and still stop
 * telling a caller what to do. So a rewrite that keeps the meaning is free, and
 * one that drops the working path fails.
 */
export const EMULATION_SCOPE_NOTE =
  'This preference lasts as long as the connection that set it, not as long ' +
  'as the tab. A later call from a separate invocation will not see it: the ' +
  'tab survives and the emulation binding does not. To act on it, emulate ' +
  'and capture within one invocation, or use the tool surface, where one ' +
  'connection spans the calls.';

/**
 * Turn a validated request into the one a driver can be handed, reading an
 * upload's files on the way.
 *
 * Every other verb passes through untouched, because for every other verb the
 * two shapes are already the same thing. `upload` is where a caller's names
 * become bytes, and this is the only place that conversion happens — the
 * driver seam has no variant that carries a name, so there is no second route.
 *
 * ── Why the read happens before `admit` rather than after the commit ────
 *
 * The rule this file keeps is that **browser** work happens after the
 * transaction commits (§2.4b), and the read is not browser work — it touches
 * this machine's filesystem and no connection. Doing it here means a refusal
 * from the containment guard behaves like every other conventional refusal:
 * no lease renewed, no event appended, no tab reached. Doing it in the
 * after-commit closure would have appended an `act` event describing an upload
 * that then refused, which is a ledger row for something that did not happen.
 *
 * What it costs is that an upload reads its files before it knows the tab is
 * still owned, so a caller whose lease has lapsed pays for a read that is then
 * thrown away. That is bounded by the size caps and it is the cheaper of the
 * two mistakes.
 */
function resolveActionFiles(
  validated: ValidatedAction,
  uploadRoot: string | undefined,
): ActionRequest {
  if (validated.action !== 'upload') {
    return validated;
  }
  // Established by the caller, which refuses before reaching here when no
  // root is configured. A throw rather than a refusal: reaching this with no
  // root would be a bug in this file, not something a caller did.
  if (uploadRoot === undefined) {
    throw new Error('an upload reached the resolver with no upload root configured');
  }
  return {
    action: validated.action,
    ref: validated.ref,
    files: readUploadFiles(uploadRoot, validated.paths),
  };
}

/**
 * `act` (§3.6) — one interaction against an owned tab.
 *
 * The argument shape is turned from `unknown` into the driver's discriminated
 * union by `validateAction`, which is the boundary the driver seam asks for:
 * no cast, and thirteen actions each with their own required fields.
 */
export function decideAct(scope: ArbitrationScope, input: ActInput): ArbitrationOutcome<ActResult> {
  const validated = validateAction(input.request);

  // **`upload` is refused for an unconfigured root before `admit`**, with
  // everything else it needs, so that a caller on an installation where the
  // verb is switched off is told so without a lease being renewed, an event
  // being appended or a tab being reached. That ordering is this file's rule
  // for every conventional refusal and it is not relaxed for the one verb
  // that needs configuration to answer.
  if (validated.action === 'upload' && input.uploadRoot === undefined) {
    throw new PageRefusal(
      'act.upload_root_configured',
      "This service has no upload root configured, so it cannot read files from this machine. An operator sets BROKER_UPLOAD_ROOT to a directory holding the files that may be uploaded; until then, upload is off. It must not be the profile root, the artefact root or the store's directory — the service refuses to start if it overlaps any of them.",
      { action: 'upload' },
    );
  }

  // ── Secrets (§3.8a), refused before admission like every other shape ──
  //
  // A sentinel anywhere it is not resolved, or any sentinel at all on an
  // installation with no resolver, is refused here: no lease renewed, no
  // event appended, no tab reached.
  const secretNames = requestedSecretNames(validated);
  refuseUnresolvable(secretNames, input.secretResolver);

  const request = resolveActionFiles(validated, input.uploadRoot);
  const { lease, tab, expiresAt } = admit(scope, input, 'act');

  // **The attached door, before any row and before any work** (§13n, and
  // the act-site fence S2 widens): an action the gate can refuse on what
  // this layer already holds — the verb, the site, the configured list — is
  // refused as `act`'s own denial: no `allow` row, no secret bookkeeping, no
  // after-commit closure, and so no `pageFor` opening a tab on the way to a
  // refusal.
  //
  // **The gate here is the session's own `decide`**, called with only the
  // facts this door can honestly hold: no page facts (the browser is not
  // asked anything inside the transaction), and the site read from
  // `tabs.last_url` — the address the **last navigation reported arriving
  // at**, not the one it requested, because a redirect that leaves a
  // read-only site on an acting site is exactly the case the fence exists
  // for. `pageHasSecretField: false` is not a claim about the page; it is
  // the honest statement that this door has not read one, and it can only
  // make this door *more* permissive than the session's fuller decision —
  // which then re-decides with the real facts, and its refusals get their
  // own deny rows. Two doors, one gate function, so they cannot drift.
  if (browserKind(scope, tab.browserId) === 'attached') {
    const arrival = scope.db
      .prepare<{ id: string }, { last_url: string | null }>(
        'SELECT last_url FROM tabs WHERE id = @id',
      )
      .get({ id: tab.tabId });
    const decision = gateDecide({
      siteHost: hostOf(arrival?.last_url ?? ''),
      verb: request.action,
      ...(request.action === 'press' ? { value: request.value } : {}),
      stage: 'fence',
      pageHasSecretField: false,
      actSites: resolveActSites(input.attachedActSites),
    });
    if (decision.decision !== 'allow') {
      refuseAttachedOperation(
        scope,
        lease,
        tab,
        'act',
        decision.decision,
        `${decision.message} Nothing was asked of the browser, and no tab was opened.`,
        { action: request.action },
      );
    }
  }

  // Read before this call's own names are recorded, so `received` means
  // "before this call" — the driver resolves those for scrubbing and this
  // call's own as it types them.
  const receivedBefore = receivedSecretNames(scope.db, tab.tabId);
  recordSecretsRequested(scope.db, tab.tabId, secretNames);

  append(scope.db, {
    kind: 'act',
    outcome: 'allow',
    adapter: scope.adapter,
    claimId: lease.claimId,
    tabId: tab.tabId,
    sessionId: lease.sessionId,
    browserId: tab.browserId,
    // **Richer detail for the one verb that moves data from this machine
    // into a shared, signed-in browser**, following the precedent `evaluate`
    // sets with `expressionBytes`. If a file ever does leave by this route,
    // this row is the only thing that will say which lease, which session and
    // which file.
    //
    // **Names, never resolved paths.** The relative name is what identifies
    // the file to anyone reading the ledger; the absolute path is specific to
    // one machine, which is rule one of `src/artifacts/store.ts`.
    detail:
      request.action === 'upload'
        ? {
            action: request.action,
            files: request.files.length,
            bytes: request.files.reduce((total, file) => total + file.bytes.byteLength, 0),
            names: request.files.map((file) => file.name),
          }
        : {
            action: request.action,
            // **Names, never values** — and a sentinel is all this row could
            // ever have seen, because nothing is resolved until after commit.
            ...(secretNames.length === 0 ? {} : { secrets: secretNames }),
          },
  });

  const secrets = secretScopeFor(input.secretResolver, receivedBefore, secretNames, {
    db: scope.db,
    adapter: scope.adapter,
    claimId: lease.claimId,
    tabId: tab.tabId,
    sessionId: lease.sessionId,
    browserId: tab.browserId,
  });
  // The attached session's acting calls carry the grant seam's caller half;
  // every other session is handed the plain call. The token itself is passed
  // through untouched and is never written to a row, a detail, or a message
  // on any path out of this file.
  const attachedContext: AttachedActContext | undefined =
    browserKind(scope, tab.browserId) === 'attached'
      ? {
          claimId: lease.claimId,
          leaseKey: input.key,
          ...(input.ownerGrant === undefined ? {} : { ownerGrant: input.ownerGrant }),
        }
      : undefined;
  const work = afterCommitWork(
    scope,
    input,
    tab,
    (session, page) => actAttached(session, page, request, secrets, attachedContext),
    lease.claimId,
    // Session refusals this verb can still hit after admission: the gate's
    // page-fact half (which control a press reaches, what a ref is, whether
    // this replays across a navigation, what the grant says) is only
    // knowable at execution time, and each of those owes its own deny row —
    // `attachedDenial` lets the catch name the refusing rule, not pin one.
    { kind: 'act', sessionId: lease.sessionId, detail: { action: request.action } },
  );
  return {
    value: withPageDriven(
      {
        claimId: lease.claimId,
        tabId: tab.tabId,
        expiresAt,
        action: request.action,
        // Derived from the action that was validated, in the one place that
        // knows which action ran — the same property `pageDriven` is built
        // for. Spread away on the other twelve so the field's presence is
        // itself the signal, with no "" to mistake for a scope nobody stated.
        ...(request.action === 'emulate' ? { emulationScope: EMULATION_SCOPE_NOTE } : {}),
      },
      work,
    ),
    afterCommit: work.afterCommit,
  };
}

/* ───────────────────────── saved login (§3.8b) ───────────────────────── */

/** What a caller is refused with after the step closed its tab. */
const CLOSED_FOR_PASSWORD =
  'A saved password could not be cleared from this lease’s page, so the tab was closed (or, where it would not close, is for a person to close) and the lease was ended. Claim again to get a fresh tab.';

/**
 * Write down a tab the saved-login step closed: its row ends like any closed
 * tab's, and its lease with it, since a lease is one tab (§2.3).
 */
function endClosedTab(
  db: ArbitrationScope['db'],
  event: {
    readonly adapter: ArbitrationScope['adapter'];
    readonly claimId: string;
    readonly tabId: string;
    readonly sessionId: string;
    readonly browserId: string;
  },
  closed: boolean,
): void {
  const at = new Date().toISOString();
  updateSweptTabs(db, [event], at);
  (closed ? recordTabClosed : recordTabCloseFailed)(db, event.tabId, at);
  db.prepare(
    `UPDATE claims
        SET state = 'revoked', revoke_reason = ?, ended_at = ?, updated_at = ?
      WHERE id = ? AND state = 'active'`,
  ).run(CLOSED_FOR_PASSWORD, at, at, event.claimId);
  append(db, {
    kind: 'tab_closing',
    outcome: 'allow',
    ...event,
    detail: { why: 'a saved password could not be cleared from the page' },
  });
}

export interface SavedLoginInput extends TabOperationInput {
  /** The label of the login the caller asked for. */
  readonly login: unknown;
  /** The sealed login. Never written to a row, a detail or a message. */
  readonly ticket: unknown;
  /** The owner-grant secret a ticket's key is derived from. */
  readonly grantSecret: string | undefined;
  /** The tickets this process has already accepted. */
  readonly usedTickets: UsedTickets;
}

export interface SavedLoginResult extends TabOperationResult {
  /** What the step came to; absent when it was refused or no page was driven. */
  readonly outcome?: SavedLoginAnswer['outcome'];
  readonly label?: string;
  readonly username?: string;
  /** Where the tab is, without query or fragment. */
  readonly url?: string;
  /** Set when the tab had to be closed to get the password out of it. */
  readonly tabClosed?: true;
  /** Set when that close failed: the password is still in the page. */
  readonly notCleared?: true;
}

/**
 * `sign_in_saved` (§3.8b) — sign in on this lease's attached tab with a saved
 * login that arrives sealed.
 *
 * What can be decided without the page is decided here, before anything is
 * written; what needs the page is the session's (`browser/signin-flow.ts`),
 * and a refusal there writes its own `deny` row.
 */
export function decideSavedLogin(
  scope: ArbitrationScope,
  input: SavedLoginInput,
): ArbitrationOutcome<SavedLoginResult> {
  const wanted = typeof input.login === 'string' ? input.login.trim() : '';
  if (wanted === '' || wanted.length > 128) {
    throw new PageRefusal(
      'signin.saved_login_ticket',
      'Name the saved login to use, as "login": its label, 1 to 128 characters.',
    );
  }
  const { lease, tab, expiresAt } = admit(scope, input, 'act');
  if (browserKind(scope, tab.browserId) !== 'attached') {
    throw new PageRefusal(
      'signin.saved_login_attached',
      'A saved login is used only on an attached browser. On this service\'s own browsers, use browser_sign_in with action "request" and let a person sign in.',
    );
  }
  if (input.ticket === undefined || input.ticket === '') {
    throw new PageRefusal(
      'signin.saved_login_ticket',
      'This step needs a login ticket, which the app holding your saved logins adds to the call itself; do not write one. None arrived, so either no app here holds saved logins or it did not recognise the call. Ask the person to sign in instead (action "request").',
    );
  }
  const nowSeconds = Math.floor(Date.now() / 1_000);
  const opened = openTicket(input.ticket, {
    grantSecret: input.grantSecret,
    leaseKey: input.key,
    nowSeconds,
  });
  if (!opened.ok) {
    throw new PageRefusal(
      'signin.saved_login_ticket',
      `The login ticket was not accepted: ${opened.reason}. Nothing was typed.`,
    );
  }
  const { login } = opened;
  if (login.label.toLowerCase() !== wanted.toLowerCase()) {
    throw new PageRefusal(
      'signin.saved_login_ticket',
      'The login ticket is for a different login than the one asked for. Nothing was typed.',
    );
  }
  if (!spendTicket(input.usedTickets, login, nowSeconds)) {
    throw new PageRefusal(
      'signin.saved_login_ticket',
      'This login ticket has been used already, and each is good once. Nothing was typed.',
    );
  }

  const detail = { action: 'saved_login', login: login.label };
  const event = {
    adapter: scope.adapter,
    claimId: lease.claimId,
    tabId: tab.tabId,
    sessionId: lease.sessionId,
    browserId: tab.browserId,
  } as const;
  append(scope.db, { kind: 'act', outcome: 'allow', ...event, detail });

  let answer: SavedLoginAnswer | undefined;
  const work = afterCommitWork(
    scope,
    input,
    tab,
    async (session, page) => {
      try {
        if (!(session instanceof AttachedBrowserSession)) {
          throw new BrokerError(
            'signin.saved_login_attached',
            'A saved login is used only on an attached browser.',
          );
        }
        answer = await session.signInSaved(
          page,
          login,
          (origin) => {
            // From here the tab has received a secret: its reads are scrubbed
            // and `evaluate` is refused on it for the rest of the lease.
            recordSecretsRequested(scope.db, tab.tabId, [login.label]);
            append(scope.db, {
              kind: 'secret_filled',
              outcome: 'allow',
              ...event,
              detail: { name: login.label, origin, field: 'password' },
            });
          },
          // The tab was closed to get the password out of it.
          (closed) => endClosedTab(scope.db, event, closed === 'closed'),
        );
        if (answer.url !== undefined) {
          scope.db
            .prepare<{ url: string; id: string }, void>(
              'UPDATE tabs SET last_url = @url WHERE id = @id',
            )
            .run({ url: answer.url, id: tab.tabId });
        }
      } catch (error) {
        if (error instanceof BrokerError) {
          append(scope.db, {
            kind: 'act',
            outcome: 'deny',
            guard: error.rule,
            ...event,
            detail,
          });
        }
        throw error;
      }
    },
    lease.claimId,
  );

  const value: SavedLoginResult = withPageDriven(
    { claimId: lease.claimId, tabId: tab.tabId, expiresAt },
    work,
  );
  const reported = {
    outcome: () => answer?.outcome,
    label: () => (answer === undefined ? undefined : login.label),
    username: () => (answer === undefined ? undefined : login.username),
    url: () => answer?.url,
    tabClosed: () => answer?.tabClosed,
    notCleared: () => answer?.notCleared,
  };
  for (const [name, get] of Object.entries(reported)) {
    Object.defineProperty(value, name, { get, enumerable: true });
  }
  return { value, afterCommit: work.afterCommit };
}

export interface ReadInput extends TabOperationInput {
  readonly artifacts?: unknown;
  /**
   * Narrow the snapshot to matching lines and their ancestors.
   *
   * `unknown` like its neighbour, because what arrives here is whatever a
   * caller sent and the validation is `resolveSnapshotFilter`'s job — a typed
   * field here would be a claim this layer is not the one that checks.
   */
  readonly find?: unknown;
  /**
   * Return the artefact text back through the call, windowed, instead of
   * leaving the caller to open the file. Every kind, not just the snapshot.
   *
   * Validated by `resolveReadWindow` before admission, so an inert `offset`
   * or `limit` — the defect this repository has named and measured elsewhere
   * — is refused here rather than dropped at the call site.
   */
  readonly inline?: unknown;
  /** First character of the window; `unknown` for the same reason as above. */
  readonly offset?: unknown;
  /** Most characters the window returns; `unknown` for the same reason. */
  readonly limit?: unknown;
  /**
   * Where the artefacts were written, so an inline read can read them back.
   *
   * **Optional for exactly the reason {@link EvaluateInput.artifacts} is**:
   * a caller with no browser has no artefact to read back, and every guard
   * here is testable without either. A caller that supplies a browser and an
   * `inline` request with no store gets the ordinary after-commit failure
   * path — see the throw inside the closure below — rather than a silent
   * downgrade to a path-only answer, because the caller asked for text.
   */
  readonly artifactStore?: ArtifactStore;
}

export interface ReadResult extends TabOperationResult {
  /**
   * What will be collected, in the seam's declared order.
   *
   * **`snapshot` is always in it**, whatever was asked for — the resolver
   * adds it, because a read whose result cannot be tied back to a page state
   * is a read nobody can act on.
   */
  readonly artifacts: readonly ReadArtifact[];
  /**
   * The windowed text of each artefact, **present exactly when the caller
   * asked for `inline`** — and absent otherwise, including on a read that
   * could not produce one (see the throw in {@link decideRead}).
   *
   * `collected` is present alongside it, because the file exists on disk
   * whichever way the answer is phrased: the window is about what enters the
   * conversation, not about whether the artefact was written. A caller that
   * paged to the end of an inline read and then wants the whole artefact has
   * the path to open it, and nothing had to be withheld to teach that
   * distinction.
   */
  readonly inlined?: readonly InlinedArtifact[];
  /**
   * Where each one was written, once the work has run.
   *
   * ── Why naming the artefact was not enough ──────────────────────────────
   *
   * Naming the artefact is not enough on its own. The driver's `read` returns
   * an {@link ArtifactResult} per artefact, carrying a path, and a handler that
   * reports only the names tells a caller *what* was collected and never
   * *where* — while `capture` next door returns
   * `"path": "claims/<id>/images/…"`. The natural inference from that, "the
   * same place as my captures", is wrong: reads land in a sibling directory
   * keyed by page and timestamp rather than under the claim.
   *
   * The cost was not merely a detour. `act` refuses a CSS selector and tells
   * the caller to use a reference from a snapshot — correctly, and with a good
   * message — so a caller who cannot find the snapshot cannot click anything.
   * A field session concluded the read had silently failed, and only found the
   * files by looking around the artefact root.
   *
   * **Absent when the page was not driven**, which is the discipline
   * {@link CaptureResult.capture} and {@link EvaluateResult.result} both keep:
   * a caller that reached no page should find no field rather than an empty
   * list it has to tell apart from a read that genuinely collected nothing.
   * `pageDriven` is the field that says which happened.
   */
  readonly collected?: readonly CollectedArtifact[];
}

/**
 * One artefact a read wrote, and where.
 *
 * A narrowing of the seam's own {@link ArtifactResult}: `truncated` is not
 * carried, because nothing in this service truncates yet and reporting a
 * constant `false` to every caller would be inventing a policy the row that
 * owns it has not argued for.
 */
export interface CollectedArtifact {
  readonly artifact: ReadArtifact;
  /** Where the file is, as a caller can open it. */
  readonly path: string;
  readonly bytes: number;
}

/**
 * One artefact's text, cut to the window the caller asked for.
 *
 * Carries the coordinates (`start`, `end`, `total`, `nextOffset`) and not
 * just the slice, for the reason `applyReadWindow` gives: the next window
 * has to be derivable from this answer alone, and a caller that re-asks the
 * range it already used is a caller that read the same page twice.
 */
export interface InlinedArtifact extends WindowedText {
  readonly artifact: ReadArtifact;
}

/**
 * `read` (§3.7) — collect artifacts from an owned tab.
 */
export function decideRead(
  scope: ArbitrationScope,
  input: ReadInput,
): ArbitrationOutcome<ReadResult> {
  const artifacts = resolveReadArtifacts(input.artifacts);
  // Validated beside the artefact list and before admission, so a malformed
  // pattern is refused without a lease having been touched — the same order
  // the artefact check already keeps, and for the same reason: a caller whose
  // request cannot be honoured should not learn that from a ledger entry.
  const snapshotFind = resolveSnapshotFilter(input.find);
  // Same order and same reason for the window. A caller who typed `offset`
  // without `inline` — an inert argument, which is this repository's named
  // defect — is refused before the lease is renewed, before the row is
  // written, and before any tab is reached.
  const window = resolveReadWindow(input.inline, input.offset, input.limit);
  const { lease, tab, expiresAt } = admit(scope, input, 'read');

  append(scope.db, {
    kind: 'read',
    outcome: 'allow',
    adapter: scope.adapter,
    claimId: lease.claimId,
    tabId: tab.tabId,
    sessionId: lease.sessionId,
    browserId: tab.browserId,
    detail: {
      artifacts: [...artifacts],
      // Recorded because a filtered snapshot and a whole one are the same
      // artefact name and the same path shape in the ledger, and "why is this
      // snapshot three lines long" is otherwise unanswerable after the fact.
      // Absent rather than empty when nothing was asked for.
      ...(snapshotFind === undefined
        ? {}
        : {
            find:
              snapshotFind.kind === 'text' ? snapshotFind.text : `/${snapshotFind.pattern.source}/`,
          }),
      // The same argument one line up, applied to the window: an inline read
      // and a path read write the same file, and "why did this read come back
      // with four thousand characters" has to be answerable from the row.
      // The numbers only — the text itself never reaches the ledger.
      ...(window === undefined ? {} : { inline: true, offset: window.offset, limit: window.limit }),
    },
  });

  // Set inside the after-commit closure and read by the getter below — the
  // same arrangement `decideCapture` uses for `written`, and for the same
  // reason: the paths do not exist until the work has run, so a value read
  // eagerly here would always be empty.
  let collected: readonly CollectedArtifact[] | undefined;
  // Same arrangement again: the windowed text is cut from the file the read
  // has just written, so it cannot exist before the work has run either.
  let inlined: readonly InlinedArtifact[] | undefined;
  const secrets = secretScopeFor(
    input.secretResolver,
    receivedSecretNames(scope.db, tab.tabId),
    [],
    {
      db: scope.db,
      adapter: scope.adapter,
      claimId: lease.claimId,
      tabId: tab.tabId,
      sessionId: lease.sessionId,
      browserId: tab.browserId,
    },
  );

  const work = afterCommitWork(
    scope,
    input,
    tab,
    async (session, page) => {
      // The filter is passed positionally rather than spread into an options
      // object built above, because a conditionally-spread property is
      // exactly how `tier` was assembled at the bridge and dropped at the
      // call site with the compiler silent (excess-property checks do not
      // apply to conditional spreads). Here the value either reaches the seam
      // or does not typecheck.
      const results = await session.read(page, artifacts, { snapshotFind, secrets });
      // **The return value is what carries the paths.** The driver knows them;
      // a handler that ignores this leaves the caller unable to open anything
      // it just collected.
      collected = results.map((result) => ({
        artifact: result.artifact,
        path: result.path,
        bytes: result.bytes,
      }));

      if (window !== undefined) {
        // ── The text half, cut from the file the read has just written ──────
        //
        // **The store here, or nothing.** An inline request with no artifact
        // store cannot be honoured in either of the two shapes §3.9 allows —
        // the text is in the file, and there is no file to read. Thrown
        // rather than returned, for the reason `decideCapture` gives where a
        // browser arrives without a store: running on would report
        // `pageDriven: true` for a call whose answer the caller cannot reach,
        // and the caller asked for text. The ordinary after-commit failure
        // path tells it plainly, with `notDrivenReason` naming which half was
        // missing.
        if (input.artifactStore === undefined) {
          throw new BrokerError(
            'read.window_shape',
            'An inline read returns the artefact text, which lives in the file the read writes — and this call supplied a browser without an artifact store to read it back from. Nothing was returned.',
          );
        }

        // The file the **driver** named, under the directory **this service**
        // handed it (§1.7a: the driver refuses to choose a location while
        // still choosing a name; the wiring row decided the directory). It is
        // not a caller-supplied path, which is what `ArtifactStore.resolve`
        // exists to police (§1.9, `artifact.no_request_path` — *"a caller
        // never supplies a filesystem path"*), and it is absolute by
        // construction, which that resolver would refuse on sight. So the
        // containment that guard supplies is already true of this path by
        // where it came from, and re-asking it here would be the second
        // resolver this repository warns about — one that would also, here,
        // be wrong.
        inlined = results.map((result) => {
          const text = readFileSync(result.path, 'utf8');
          return { artifact: result.artifact, ...applyReadWindow(text, window) };
        });
      }
    },
    lease.claimId,
  );

  const value = withPageDriven(
    { claimId: lease.claimId, tabId: tab.tabId, expiresAt, artifacts },
    work,
  );

  return {
    // Enumerable, deliberately: both surfaces serialise their result, and a
    // getter that is not enumerable is invisible to `JSON.stringify` — present
    // in process, absent on the wire. `inlined` composes the same way for the
    // same reason, and stays absent on the wire exactly when no window was
    // asked for: presence is the signal there too.
    value: Object.defineProperty(
      Object.defineProperty(value, 'collected', {
        get: () => collected,
        enumerable: true,
      }),
      'inlined',
      { get: () => inlined, enumerable: true },
    ),
    afterCommit: work.afterCommit,
  };
}

export interface EvaluateInput extends TabOperationInput {
  readonly expression: unknown;
  /**
   * Where a result too large to return inline is written (§3.10).
   *
   * **Optional for the same reason {@link CaptureInput.artifacts} is**: a
   * caller with no browser has no result to spill, and every guard in this
   * handler is testable without either. A caller that supplies a session and
   * no store can still evaluate — a small result comes back inline, which is
   * the overwhelmingly common case — and only a result past the cap has
   * nowhere to go. That case says so rather than being silently dropped; see
   * {@link decideEvaluate}.
   */
  readonly artifacts?: ArtifactStore;
  /**
   * The act-site list, handed in on the same terms as
   * {@link ActInput.attachedActSites}. An attached browser evaluates only on a
   * listed site.
   */
  readonly attachedActSites?: ActSiteInput;
  /**
   * An owner grant for this exact expression, carried by an operator-side
   * retry. Opaque to this layer on the terms {@link ActInput.ownerGrant} is:
   * passed to the attached session untouched, and never logged, recorded or
   * quoted back.
   */
  readonly ownerGrant?: string;
}

export interface EvaluateResult extends TabOperationResult {
  /** How many bytes the expression itself was, having passed the bound. */
  readonly expressionBytes: number;
  /**
   * What the expression evaluated to, and where it ended up (§3.10 — "returns
   * the value inline when it is small, and a path when it is not").
   *
   * **Absent when the page was not driven**, which is the same discipline
   * {@link CaptureResult.capture} keeps: a caller that reached no page should
   * find no field rather than a `null` it has to tell apart from an
   * expression that genuinely evaluated to one. `pageDriven` is the field
   * that says which happened.
   */
  readonly result?: EvaluationOutcome;
}

/**
 * An evaluation's value, in whichever of the two places §3.10 puts it.
 *
 * **The two are a union rather than two optional fields on one object**, so
 * there is no shape in which both are present and no shape in which neither
 * is. A caller branches on `spilled`, which is the same question the cap
 * asks, rather than on which field happens to be defined.
 */
export type EvaluationOutcome = InlineEvaluation | SpilledEvaluation;

/** Small enough to come back inline. */
export interface InlineEvaluation {
  readonly spilled: false;
  /** The serialised value, as JSON text. */
  readonly value: string;
  readonly bytes: number;
}

/** Past the inline cap, so it went to a file (§3.10). */
export interface SpilledEvaluation {
  readonly spilled: true;
  /** **Relative to the artifact root** (§1.7a), which is the only form stored. */
  readonly path: string;
  readonly bytes: number;
}

/**
 * `evaluate` (§3.9) — run an expression in an owned tab.
 *
 * The expression is bounded and otherwise uninspected: there is no allowlist
 * and no filtering, which `pages.ts` states as a deliberate position rather
 * than an omission. **This handler adds no target, context, world or scope
 * argument to that path**, which that file's comment names as the specific
 * way the capability it declined would arrive back by accident.
 */
export function decideEvaluate(
  scope: ArbitrationScope,
  input: EvaluateInput,
): ArbitrationOutcome<EvaluateResult> {
  const expression = validateExpression(input.expression);
  refuseSentinelIn(expression, 'evaluate.secret_placement', 'an expression');
  const { lease, tab, expiresAt } = admit(scope, input, 'evaluate');

  // ── Refused outright on a tab that has received a secret (§3.8a) ──────
  //
  // An expression can read any field, and its result is the one output whose
  // shape the caller chooses — so no scrubbing of it can be complete. The
  // refusal is recorded, and thrown before the `evaluate` row or any browser
  // work: the expression never reaches the page. It comes before the attached
  // fences, so nobody is asked to approve an expression that would not run.
  try {
    refuseEvaluateOnSecretTab(scope.db, tab.tabId);
  } catch (refusal) {
    scope.recordRefusal({
      kind: 'evaluate',
      outcome: 'deny',
      guard: 'evaluate.secret_tab',
      adapter: scope.adapter,
      claimId: lease.claimId,
      tabId: tab.tabId,
      sessionId: lease.sessionId,
      browserId: tab.browserId,
      detail: { expressionBytes: Buffer.byteLength(expression, 'utf8') },
    });
    throw refusal;
  }

  // ── An attached browser: the two fences, before any row, tab or work ──
  //
  // An expression is a program, and on a browser that holds a person's
  // session it reaches everything the page can (§13n, §13q). So the call is
  // refused here — as `evaluate`'s own denial, before the `evaluate` row,
  // with no tab opened on the way — unless the
  // page's site is on the act list **and** the call carries a grant. The grant
  // is verified by the session, which holds the registry that spends it; this
  // door's job is to make sure an agent's call, which carries none, never
  // reaches the browser. The expression text is in every denial's detail,
  // bounded by `validateExpression`: the ledger is the record of what was
  // asked, including what was refused.
  const expressionBytes = Buffer.byteLength(expression, 'utf8');
  const attached = browserKind(scope, tab.browserId) === 'attached';
  const attachedDetail = { expressionBytes, expression };
  if (attached) {
    const arrival = scope.db
      .prepare<{ id: string }, { last_url: string | null }>(
        'SELECT last_url FROM tabs WHERE id = @id',
      )
      .get({ id: tab.tabId });
    // An agent's call carries no grant, so it is asked the whole question and
    // is refused `needs_owner` here, before anything exists to undo. A call
    // that carries one is asked the site question only: the session holds the
    // registry that verifies and spends the grant.
    const decision = gateDecideEvaluate({
      siteHost: hostOf(arrival?.last_url ?? ''),
      actSites: resolveActSites(input.attachedActSites),
      ...(input.ownerGrant === undefined ? {} : { stage: 'fence' as const }),
    });
    if (decision.decision !== 'allow') {
      refuseAttachedOperation(
        scope,
        lease,
        tab,
        'evaluate',
        decision.decision,
        `${decision.message} Nothing was asked of the browser, and no tab was opened.`,
        attachedDetail,
      );
    }
  }

  append(scope.db, {
    kind: 'evaluate',
    outcome: 'allow',
    adapter: scope.adapter,
    claimId: lease.claimId,
    tabId: tab.tabId,
    sessionId: lease.sessionId,
    browserId: tab.browserId,
    // On a launched browser the expression itself is not recorded: it is
    // caller code, it can be four kilobytes of it, and the ledger is read by
    // people. On an attached one it is the record of what ran in a person's
    // session, so it is, bounded by the expression limit.
    detail: attached ? attachedDetail : { expressionBytes },
  });

  // Set inside the after-commit closure and read by the getter below — the
  // arrangement `decideCapture` uses for `written`, and for the same reason:
  // the value does not exist until the work has run, so a copy taken here
  // would always be absent. **This is row #24's missing half.** The
  // evaluation already happened in after-commit, correctly (§2.4b); what was
  // absent was any path by which its value reached the caller.
  let evaluated: EvaluationOutcome | undefined;
  const artifacts = input.artifacts;

  // The attached session's evaluation carries the grant seam's caller half,
  // as an acting call does; every other session is handed the plain call.
  const attachedContext: AttachedActContext | undefined = attached
    ? {
        claimId: lease.claimId,
        leaseKey: input.key,
        ...(input.ownerGrant === undefined ? {} : { ownerGrant: input.ownerGrant }),
      }
    : undefined;

  const work = afterCommitWork(
    scope,
    input,
    tab,
    async (session, page) => {
      const result = await evaluateAttached(session, page, expression, attachedContext);
      // The spill decision is made against the result the page actually
      // produced, which is only knowable here. `disposeEvaluationResult` is
      // what decides it, and it is the same function the seam's own tests
      // measure.
      const disposition = disposeEvaluationResult(result.value);

      if (!disposition.spill) {
        evaluated = { spilled: false, value: disposition.serialised, bytes: disposition.bytes };
        return;
      }

      // ── Past the cap, and nowhere to put it ──────────────────────────────
      //
      // **Thrown rather than returned**, for the reason `decideCapture` gives
      // where it is handed a browser and no store: running to completion here
      // would report `pageDriven: true` for a call whose value the caller
      // cannot reach, in either place §3.10 says it may be. Throwing takes the
      // ordinary after-commit failure path — swallowed by the runner, ledger
      // row and decision still committed — so the caller is told plainly, and
      // `notDrivenReason` carries which of the two it was.
      if (artifacts === undefined) {
        throw new BrokerError(
          'evaluate.result_serialisable',
          `That expression produced ${String(disposition.bytes)} bytes, past the ${String(MAX_INLINE_RESULT_BYTES)}-byte inline limit, and this call supplied no artifact store to spill it into. Nothing was returned.`,
        );
      }

      // The same store, the same refusal and the same relative-path form every
      // other artefact uses (§1.7a). Written through `ArtifactStore.write` and
      // not `writeFileSync`, because that method is the single implementation
      // that refuses a name resolving outside the root.
      const stored = artifacts.write(
        lease.claimId,
        'snapshots',
        evaluationFileName(new Date(), lease.claimId),
        Buffer.from(disposition.serialised, 'utf8'),
      );
      evaluated = { spilled: true, path: stored.relativePath, bytes: disposition.bytes };
    },
    lease.claimId,
    // A session refusal of an allowed evaluate — an off-list page at the
    // moment it runs, a forged, expired or replayed grant — owes its own
    // `deny` row, with the expression, beside the `allow` row above.
    attached ? { kind: 'evaluate', sessionId: lease.sessionId, detail: attachedDetail } : undefined,
  );

  return {
    value: withPageDriven(
      {
        claimId: lease.claimId,
        tabId: tab.tabId,
        expiresAt,
        expressionBytes,
        // A getter for the same reason `pageDriven` is one — see
        // {@link withPageDriven}. Read eagerly it would always be absent.
        get result() {
          return evaluated;
        },
      },
      work,
    ),
    afterCommit: work.afterCommit,
  };
}

/**
 * What a spilled evaluation is called on disk.
 *
 * Every part is derived rather than supplied: an instant and the claim, both
 * of which this service generates. **Nothing a caller sent reaches the name**
 * — not the expression, not the value — which is `names.ts`'s rule one
 * (a file name travels further than a column does) applied to the one
 * artefact whose contents are entirely the caller's.
 *
 * `.json` because the contents are exactly what `JSON.stringify` produced,
 * and a reader opening the file should be able to tell.
 */
function evaluationFileName(when: Date, claimId: string): string {
  return `evaluation-${stampFromInstant(when)}-${sanitiseLabel(claimId)}.json`;
}

/* ───────────────────────── download (§3.18) ───────────────────────── */

export interface DownloadInput extends TabOperationInput {
  readonly url: unknown;
  /**
   * A word to put in front of the saved name. **A label, never a location** —
   * it goes through the same name-reduction as every other derived part
   * (§1.7a), and nothing here treats it as a path, an extension, or a hint
   * about where the file goes.
   *
   * Typed as `string` rather than `unknown` because the adapters coerce: a
   * non-string label is an argument mistake the surfaces refuse in their own
   * vocabulary before it arrives here, the same split the capture tier keeps.
   */
  readonly label?: string;
  /**
   * The byte ceiling for one download (`BROKER_DOWNLOAD_MAX_BYTES`).
   *
   * **Handed in, never read here** — the same one-snapshot discipline as the
   * act-site list and the upload root: the in-page ceiling and the service's
   * re-check must be measured against one number, not two reads of a process
   * environment that could disagree inside one call. The broker always
   * supplies it; a caller that omits it gets {@link DEFAULT_DOWNLOAD_MAX_BYTES}
   * — the declared default, the same constant the declaration falls back to,
   * so an omission answers what a fresh installation answers and is not a
   * second ceiling living in a second file.
   */
  readonly downloadMaxBytes?: number;
  /**
   * The act-site list, handed in on the same terms as
   * {@link ActInput.attachedActSites}: a source asked at this door, asked
   * again for the arrival host after the fetch, and asked by the session at
   * its own.
   */
  readonly attachedActSites?: ActSiteInput;
  /**
   * Where the fetched file is written, supplied by the caller that owns one.
   *
   * **Optional for the same reason {@link TabOperationInput.session} is** — a
   * caller with no browser has no file to keep, and every guard in this
   * handler is testable without either. What a *pair* mismatch costs is stated
   * in {@link decideDownload}.
   */
  readonly artifacts?: ArtifactStore;
}

/**
 * What one download came home as.
 *
 * **Never the bytes.** The whole point of §3.18's shape is that a fetched
 * file lands on disk once, as an artifact of the lease, and every surface
 * that answers about it answers *about* it — name, path, size, digest,
 * source. A copy of the bytes into a tool reply would put a binary into a
 * conversation for the cost of the tokens to carry it and no benefit at all,
 * since the file is already where the caller can read it.
 */
export interface DownloadedFile {
  /** The derived name — nothing the caller or the server sent reaches it verbatim. */
  readonly name: string;
  /** **Relative to the artifact root**, forward slashes (§1.7a) — the only form stored. */
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  /** The media type the serving site reported, when it reported one. */
  readonly mime?: string;
  /**
   * The host the bytes actually came from — **the final host after any
   * redirect**, because "where did this file come from" is a question about
   * where it ended, not about what was typed.
   */
  readonly sourceHost: string;
}

export interface DownloadResult extends TabOperationResult {
  /**
   * What came home, **absent when the page was not driven** — the same
   * discipline `evaluate` keeps with its `result` field: no page, no file,
   * and no `null` to mistake for a fetch that produced nothing.
   */
  readonly download?: DownloadedFile;
}

/**
 * `download` (§3.18, §13p) — fetch a file this page links, with the page's
 * own credentials, and save it as an artifact of this lease.
 *
 * ── The order, and why it is this order ────────────────────────────────
 *
 * The address is fenced before admission (a conventional refusal: no lease
 * renewed, no row, no browser); the address is resolved against the page's
 * last arrival inside the transaction; the attached fence is asked of both
 * hosts **before any `allow` row and before any closure exists**, so a
 * site-list refusal never opens a tab on the way to saying no; the fetch runs
 * after commit (§2.4b) in the page's own context.
 *
 * **The two-host fence is the asymmetry with `act`, stated where the code
 * is** (§13p): an act touches the page the lease is on; a download reaches a
 * second host through the first. An attached lease may therefore fetch only
 * when *both* the page's host and the file's host are on the act list — the
 * list that exists because a signed-in browser must not be driven anywhere,
 * and a signed-in fetch out to an off-list host is the same breach by a
 * quieter route.
 */
export function decideDownload(
  scope: ArbitrationScope,
  input: DownloadInput,
): ArbitrationOutcome<DownloadResult> {
  const address = validateDownloadTarget(input.url);

  const { lease, tab, expiresAt } = admit(scope, input, 'download');
  const maxBytes = input.downloadMaxBytes ?? DEFAULT_DOWNLOAD_MAX_BYTES;

  // ── Resolve the address against the page, in the store's own words ────
  //
  // `tabs.last_url` is **the address the last navigation reported arriving
  // at**, not the one it requested — the same fact the act fence reads, for
  // the same reason: a redirect is where a page ends up, and a relative
  // address is relative to where the page *is*.
  const arrival = scope.db
    .prepare<{ id: string }, { last_url: string | null }>(
      'SELECT last_url FROM tabs WHERE id = @id',
    )
    .get({ id: tab.tabId });
  const pageUrl = arrival?.last_url ?? null;

  let fileAddress: string;
  try {
    fileAddress = new URL(address, pageUrl ?? undefined).toString();
  } catch {
    // A relative address with no page to read it from. Refused as a recorded
    // denial of this operation, not thrown raw, for the standing reason: a
    // ledger that answers `no` without a row cannot answer *was the rule ever
    // reached* (§1.6), and this is the one case where the answer is interesting
    // — a caller that forgot to navigate first gets the same message on every
    // route.
    //
    // **The query and fragment come off before anything is recorded or
    // quoted.** §3.18's promise is that a signed address's token reaches no
    // row and no reply, and this is the one refusal whose text is the
    // caller's own string — so it is scrubbed here rather than assumed clean.
    // The page slug already strips the query (§1.7a); this is the same rule
    // at the ledger's door, reusing the same function so the two cannot
    // drift.
    const bare = withoutQuery(address);
    scope.recordRefusal({
      kind: 'download',
      outcome: 'deny',
      guard: 'download.address_resolvable',
      adapter: scope.adapter,
      claimId: lease.claimId,
      tabId: tab.tabId,
      sessionId: lease.sessionId,
      browserId: tab.browserId,
      detail: { address: bare },
    });
    throw new PageRefusal(
      'download.address_resolvable',
      `"${bare}" is written relative to a page, but this tab has no page yet — it has not navigated anywhere that could hold a link. Navigate first, or give the file's full http(s) address.`,
      { address: bare },
    );
  }

  // **The scheme fence, asked of the resolved address.** The fence on the
  // argument could not see what a relative spelling resolves *to*: a page
  // can arrive at a browser-internal address (an error page is one), and
  // `files/x.pdf` against that base names a browser-internal address — a
  // fetch outside the page wearing the look of a link. Same rule, same
  // refusal name, asked where the answer is actually known; recorded,
  // because this one arrives after admission.
  const resolvedProtocol = new URL(fileAddress).protocol;
  if (!ALLOWED_SCHEMES.includes(resolvedProtocol)) {
    scope.recordRefusal({
      kind: 'download',
      outcome: 'deny',
      guard: 'download.scheme_allowed',
      adapter: scope.adapter,
      claimId: lease.claimId,
      tabId: tab.tabId,
      sessionId: lease.sessionId,
      browserId: tab.browserId,
      // The scheme, never the resolved address: an internal address is not a
      // secret, but the ledger records decisions, not full request strings.
      detail: { scheme: resolvedProtocol },
    });
    throw new PageRefusal(
      'download.scheme_allowed',
      `That address resolves to a "${resolvedProtocol}" address, which this service does not fetch — the page it is written against is not an ordinary web page. Give the file's full http(s) address.`,
      { scheme: resolvedProtocol, allowedSchemes: [...ALLOWED_SCHEMES] },
    );
  }

  // **The attached door, before any row and before any work** — both hosts,
  // one gate function shared with the session's own door so the two cannot
  // drift (`attached.read_only` and `attached.act_site_off_list`, reused, not
  // renamed, so the ledger and any operator's list stay one vocabulary).
  //
  // Launched leases have no such fence by design, and the honest reason is
  // capability rather than freshness: a launched lease can already run its
  // own code in the page through `browser_evaluate` — a `fetch` included —
  // so a host list on this one verb would fence nothing the lease does not
  // already have, while on the attached browser `evaluate` is refused
  // outright (§13n) and the fence is the difference between reach and no
  // reach (`DECISIONS.md` §13p). The scheme fence above and the byte ceiling
  // below are what a launched lease is asked.
  const attached = browserKind(scope, tab.browserId) === 'attached';
  if (attached) {
    const decision = gateDecideDownload({
      pageHost: hostOf(pageUrl ?? ''),
      fileHost: hostOf(fileAddress),
      actSites: resolveActSites(input.attachedActSites),
    });
    if (decision.decision !== 'allow') {
      refuseAttachedOperation(
        scope,
        lease,
        tab,
        'download',
        decision.decision,
        `${decision.message} Nothing was asked of the browser, and no file was fetched.`,
        // **The host, not the address** — and the key is `host`, the same
        // one the `allow` row and the session door's row use, so
        // `broker events` filters on one name across every download row.
        // A download address is exactly the kind of URL that carries a
        // signed query; one token in the ledger and the store has become a
        // pile of nearly-usable credentials.
        { host: hostOf(fileAddress) },
      );
    }
  }

  append(scope.db, {
    kind: 'download',
    outcome: 'allow',
    adapter: scope.adapter,
    claimId: lease.claimId,
    tabId: tab.tabId,
    sessionId: lease.sessionId,
    browserId: tab.browserId,
    // Host and ceiling only. Not the full address (a signed query must not
    // reach the ledger), not the bytes (they were never in this row's plan),
    // not the caller's label (reconstructable from the saved name, which
    // carries it reduced).
    detail: { host: hostOf(fileAddress), maxBytes },
  });

  const artifacts = input.artifacts;
  // Set inside the after-commit closure and read by the getter below — the
  // arrangement `decideEvaluate` uses for `evaluated`, for the same reason:
  // the file does not exist until the fetch has run.
  let saved: DownloadedFile | undefined;

  const work = afterCommitWork(
    scope,
    input,
    tab,
    async (session, page) => {
      if (artifacts === undefined) {
        // A session that can fetch but nowhere to keep what it fetched.
        // **Thrown rather than returned**, as the evaluation spill's missing
        // store is thrown: running to completion would report a driven page
        // whose file the caller cannot reach. The ordinary after-commit path
        // carries the sentence to `notDrivenReason` with the decision and its
        // row already committed.
        throw new BrokerError(
          'download.artifacts_configured',
          'This call supplied a browser to fetch with but no artifact store to save into. Nothing was kept.',
        );
      }

      const fetched = await session.download(page, { url: fileAddress, maxBytes });

      // **The site fence, asked of the host the bytes arrived on — before
      // anything is written** (attached leases only, §13p). The address that
      // passed the door fence is the address that was *asked for*; fetch
      // follows redirects, and a listed host's redirect can hand back bytes
      // from an off-list one with the person's session riding along. The
      // gate's own name rides the throw, so the session-door denial path in
      // {@link afterCommitWork} writes the matching `deny` row beside the
      // decision row, and nothing reaches disk. An implementation whose
      // session already refused for this (the attached session asks the same
      // question itself) never reaches this line with an off-list arrival —
      // the fence standing here too is what makes the promise not depend on
      // that.
      if (attached) {
        const arrived = gateDecideDownload({
          pageHost: hostOf(pageUrl ?? ''),
          fileHost: hostOf(fetched.finalUrl),
          actSites: resolveActSites(input.attachedActSites),
        });
        if (arrived.decision !== 'allow') {
          throw new BrokerError(
            arrived.decision,
            `${arrived.message} The fetch followed the address off the list; nothing was saved.`,
          );
        }
      }

      // The ceiling, asked a second time. The page enforced it while the body
      // streamed, but *this* process cannot write a file whose size it has
      // only been told: the number written down and the number checked have to
      // be the bytes actually in hand, or a driver that miscounts gets believed.
      const bytes = Buffer.from(fetched.base64, 'base64');
      if (bytes.length > maxBytes) {
        throw new BrokerError(
          'download.size_bounded',
          `The file arrived at ${String(bytes.length)} bytes, past this service's ${String(maxBytes)}-byte ceiling, and nothing was saved.`,
        );
      }

      const digest = createHash('sha256').update(bytes).digest('hex');
      const extension = extensionForDownload(bytes, fetched.mime);
      const name = downloadFileName({
        label: input.label,
        pageUrl: pageUrl ?? undefined,
        takenAt: new Date(),
        sha12: digest.slice(0, 12),
        extension,
      });

      // Through `ArtifactStore.write` and never a direct file write: that
      // method is the one implementation that refuses a name resolving
      // outside the root, and the name above is built to be safe, but *built
      // to be* is not the same claim as *checked by the one writer*.
      const stored = artifacts.write(lease.claimId, 'downloads', name, bytes);
      saved = {
        name,
        path: stored.relativePath,
        bytes: bytes.length,
        sha256: digest,
        ...(fetched.mime === undefined ? {} : { mime: fetched.mime }),
        sourceHost: hostOf(fetched.finalUrl),
      };
    },
    lease.claimId,
    // The session door re-decides with the page's full facts and can refuse an
    // allowed call at execution time; its refusals (the two reused gate rules)
    // owe their own deny rows.
    {
      kind: 'download',
      sessionId: lease.sessionId,
      detail: { host: hostOf(fileAddress) },
    },
  );

  return {
    value: withPageDriven(
      {
        claimId: lease.claimId,
        tabId: tab.tabId,
        expiresAt,
        // A getter for the same reason `pageDriven` is one — see
        // {@link withPageDriven}. Read eagerly it would always be absent.
        get download() {
          return saved;
        },
      },
      work,
    ),
    afterCommit: work.afterCommit,
  };
}

export interface CaptureInput extends TabOperationInput {
  readonly fullPage?: boolean;
  readonly selector?: string;
  /**
   * Where the image is written, supplied by the caller that owns one.
   *
   * **Optional for the same reason {@link TabOperationInput.session} is**: a
   * caller with no browser has no picture to store, and every guard in this
   * handler is testable without either. Supplying a session without this one
   * takes the picture and cannot keep it, so the handler treats the pair as a
   * pair — see {@link decideCapture}.
   */
  readonly artifacts?: ArtifactStore;
  /**
   * An earlier capture to diff against — `compare_to` on the tool surface and
   * `--compare-to` on the command line (§3.11).
   *
   * **Optional, and its absence is the ordinary case.** §3.11 makes the diff
   * *an argument on a capture* rather than an operation of its own, which is
   * the property that decides every branch downstream: a capture that cannot
   * find what it was told to compare against still took the picture, so it
   * returns the picture with a sentence rather than a refusal.
   *
   * Nothing in the capture pipeline sees this field. It is read here, in the
   * service operation, after `takeCapture` has already returned — which is
   * what keeps `capture.no_diff_dependency` (§7.3) true: the closure the
   * check walks starts at `src/capture/pipeline.ts`, and the pipeline neither
   * receives this argument nor knows a comparison exists.
   */
  readonly compareTo?: string;
  /**
   * The lease key of an **earlier claim of the caller's own**, presented to
   * prove that a `compareTo` capture taken before a release is its own
   * (item b0d1d20d) — `--compare-to-key` on the command line.
   *
   * ── Why a caller has to hand this over at all ──────────────────────────
   *
   * A release ends a claim and a re-claim mints a new one, so the key in hand
   * says nothing about the earlier claim. Nothing stored links the two: the
   * only column that could is `session_id`, and it is unauthenticated text
   * (`claim.ts`), so trusting it would mean any caller could read any other
   * caller's captures by naming their session. That earlier key is the one thing
   * the caller has that a stranger cannot forge — so presenting it *is* the
   * proof, and the caller keeping it is what makes the proof available after
   * the lease it belonged to has ended.
   *
   * Absent, unrecognised, or belonging to a claim that does not own the named
   * capture all end the same way: the ordinary non-disclosing sentence, which
   * is what keeps §1.9 intact for everyone who cannot produce a key.
   */
  readonly compareToKey?: string;
  /**
   * The five numbers that decide a diff's output (§6.2).
   *
   * Supplied by the caller that read the environment once, rather than read
   * here, for the reason §6.3 gives: one snapshot per process, so every rule
   * inside one operation sees one configuration. Defaulted rather than
   * required so that every existing caller and every test that never diffs is
   * unaffected by the field existing.
   */
  readonly diffSettings?: DiffSettings;
  /**
   * Which resolution rung to take the picture at (§3.11), absent meaning the
   * default rung.
   *
   * **Passed straight to the pipeline, which owns every rule about it.** No
   * validation happens here: `refuseArgumentMistakes` decides whether the tier
   * is known and whether the top one carries its written reason, in the same
   * place it decides that a selector and a full page cannot be combined. This
   * field only carries the value there.
   */
  readonly tier?: unknown;
  /**
   * The written justification the top rung requires, recorded in the ledger.
   *
   * **This pair is why the surface argument existed with nowhere to go.** The
   * ladder was built end to end — the pipeline refuses `tier="max"` without a
   * reason of 8–200 characters, the `captures` table carries the column, and
   * the telemetry rollups query it — while nothing populated either field, so
   * the rung was unreachable and the rollup that exists to learn *why callers
   * escalate* could only ever come back empty. An empty answer there reads as
   * "nobody escalates" rather than as "nothing is connected", which is the
   * inert-argument failure at the scale of a whole feature: it does not fail
   * visibly, it reports a fact that is not one.
   *
   * `unknown` for the same reason {@link CaptureInput.tier} is: the adapters
   * coerce and the pipeline validates, so a value that arrived as the wrong
   * type reaches the rule that names the accepted range rather than a
   * different one invented on the way.
   */
  readonly reason?: unknown;
}

export interface CaptureResult extends TabOperationResult {
  readonly fullPage: boolean;
  /**
   * What was written, **relative to the artifact root** (§1.7a), and absent
   * when nothing was.
   *
   * Absent rather than empty on the no-browser path: a caller that got no
   * picture should find no field, not a path to a file that is not there.
   */
  readonly capture?: {
    readonly captureId: string;
    readonly path: string;
    readonly width: number;
    readonly height: number;
    readonly bytes: number;
    /**
     * What the browser produced, before the downscale to the rung.
     *
     * Always present, so that comparing it against `width` is a thing a caller
     * can do without knowing whether some other field appeared.
     */
    readonly sourceWidth: number;
    readonly sourceHeight: number;
    /** Which rung this was actually taken at — the answer, not the request. */
    readonly tier: CaptureTier;
    /**
     * What this picture is estimated to cost to read back into a context, from
     * the dimensions written (§6.4).
     *
     * Promised by §3.11 — *"an estimated token cost"* — computed by the
     * pipeline for the whole life of the feature and dropped here, the same
     * way `sourceWidth`/`sourceHeight`/`tier` were. It is the number the whole
     * cost argument rests on, and a caller that cannot see it has to take the
     * argument on faith.
     */
    readonly estimatedTokens: number;
    /**
     * How many captures this lease has now taken, this one included (§3.11).
     *
     * The running count, not a budget: nothing is ever refused on it
     * (`capture/accounting.ts`). It is what lets a caller see the threshold
     * approaching rather than only being told once it has been crossed.
     */
    readonly capturesThisLease: number;
    /**
     * **How to escalate — present exactly when this capture landed on the
     * default rung** (§3.11): which fields to pass, `tier` and both its values,
     * and that the top rung requires a written reason.
     *
     * Absent on an escalated capture, because a caller that has already
     * escalated is not the caller this teaches.
     *
     * §3.11 argues for this one hardest, and the argument is why it is a
     * response field rather than documentation: *"a caller that cannot read
     * the fine print out of a specification it does not have open is a caller
     * that either never escalates or escalates by trial and error, and both
     * waste a call."* The pipeline built this string and the service layer
     * threw it away, so the mechanism meant to teach callers to escalate
     * reached nobody.
     */
    readonly escalation?: string;
    /**
     * The accounting warning, present on **every** capture past the threshold
     * rather than only the first (§3.11) — *"because a warning that appears
     * once has scrolled away by the time it matters."*
     *
     * **Never a refusal**, and there is no shape here that could become one:
     * the value is a string or nothing, and the capture it describes was
     * served (`capture/accounting.ts`). The text names the cheaper operation
     * that answers the same question, which is the mechanism rather than
     * decoration.
     *
     * This was the sharpest of the four gaps: `warned` has been persisted to
     * the `captures` row all along, so **the database knew something the
     * caller was never told.**
     */
    readonly warning?: string;
    /**
     * **Present exactly when the image written is smaller than the page
     * measured**, carrying the scale, both sets of dimensions and a sentence
     * saying so in words.
     *
     * Its absence means the picture is the page at full size. See
     * {@link describeReduction} for why this is a disclosure rather than a
     * refusal, and for the measurement that rejected the alternative of
     * capping width instead.
     */
    readonly reduced?: CaptureReduction;
    /**
     * How to diff a later capture against this one, spelled out rather than
     * left to be inferred from `compare_to` existing as an argument.
     *
     * **Why this exists at all.** An audit of 18 hours of agent transcripts
     * found `compare_to` used once against eighty `Read` calls that opened a
     * screenshot back into context instead — roughly 90,000 tokens each,
     * against roughly 350 for the diff `compare_to` returns. The id needed to
     * use it was sitting in the response the whole time and nothing said so.
     * Nothing else on this surface can reach a caller here: not the tool
     * description, which a compacted context has already dropped, and not a
     * later lesson learned, because there is no later call this could attach
     * to. This field appears exactly when the caller is holding the id it
     * would need — this call's own response — which needs no memory of
     * anything read earlier.
     *
     * Always present alongside `captureId`, including on a call that itself
     * used `compare_to` — the next capture is a future `compare_to` target
     * regardless of whether this one was.
     */
    readonly compareHint: string;
    /**
     * **Present when this lease has already captured this same URL at this
     * same viewport** — the repeat — carrying the prior capture's id as a
     * ready `compare_to` argument.
     *
     * ── Why this exists when {@link compareHint} already does ─────────────
     *
     * `compareHint` was the first attempt at the same problem and it was
     * **measured, over four clean days, not to change behaviour**: 36
     * expensive image reads happened in sessions that had already been handed
     * the exact pre-filled argument. Adoption stayed bimodal — two sessions in
     * ten, five of the calls from a single session inside five minutes.
     *
     * The measurement's own diagnosis is what this field is shaped by.
     * `compareHint` arrives on capture N describing what capture N+1 could do,
     * at a moment when the caller's intent is *"record this"*; the diff intent
     * forms one call later, by which time the hint has scrolled away.
     * **Discoverability on the object does not beat a reflex attached to the
     * task.** This field instead appears exactly on the call that *is* the
     * repeat — the first moment at which "I have two pictures of this" is a
     * true statement — so it is placed at the decision rather than one message
     * before it.
     *
     * **A nudge and never a refusal.** A caller with a good reason to retake a
     * full picture gets one, is not asked to justify it, and is not made to
     * argue with the tool; the capture it describes has already been taken and
     * returned. The honest position on whether *this* will move the number is
     * in the pull request rather than asserted here — the previous attempt's
     * failure is the reason to be careful about claiming otherwise.
     */
    readonly repeatOf?: CaptureRepeat;
  };
  /**
   * What the diff produced, present only when `compareTo` was supplied.
   *
   * **Absent when no diff was asked for, and present-but-`diffed: false` when
   * one was asked for and could not run.** Those are different facts and
   * collapsing them would make "you did not ask" and "you asked and it could
   * not find the target" the same answer — the confusion §1.9 spends a
   * section preventing, and the reason the field is optional rather than
   * always carrying a null-ish result.
   *
   * It carries `comparedAgainst` echoed back and `truncated` when the region
   * cap bit, both of which §1.9 requires the caller be told rather than left
   * to assume.
   *
   * **On a `diffed: false` result the findings are absent, not zeroed.**
   * `changed`, `changedPixels` and `changedRatio` are simply not there, so a
   * caller that reads `changed` without branching on `diffed` first gets
   * `undefined` rather than `false` — which is the value a comparison that ran
   * and found nothing returns, and would otherwise be indistinguishable from a
   * real all-clear. `explanation` says which of the four reasons applied.
   */
  readonly comparison?: ComparisonResult;
}

/**
 * `capture` (§3.10) — take an image of an owned tab.
 *
 * **`fullPage` defaults to false rather than being required**, which is the
 * one reading this handler had to choose: `CaptureRequest` makes the field
 * mandatory on the seam, and no validator for it exists anywhere in
 * `pages.ts`. A viewport capture is the cheaper and more common of the two
 * and is what a caller who did not think about it almost certainly wants, so
 * that is the default. The choice is recorded in the ledger either way, so a
 * caller surprised by it can see what was actually taken.
 */
export function decideCapture(
  scope: ArbitrationScope,
  input: CaptureInput,
): ArbitrationOutcome<CaptureResult> {
  const fullPage = input.fullPage === true;
  // **Before `admit`, like every other argument validation in this file.** A
  // capture that contradicts itself is refused before the lease is resolved,
  // before ownership is checked and before a single row is written, so the
  // refusal leaves nothing behind but its own ledger entry.
  validateCaptureMode({ fullPage, selector: input.selector });
  // Checked here for the same reason and in the same place. The pipeline's own
  // `refuseArgumentMistakes` still decides whether the top rung carries its
  // written reason — that rule is not duplicated here, only the one the type
  // system cannot make on text arriving from a surface.
  const tier = validateCaptureTier(input.tier);
  // **Typed as the pipeline's options, not the driver's `CaptureRequest`.**
  //
  // This annotation is the defect's whole mechanism, so it is worth naming.
  // `CaptureRequest` is the *driver* seam — what the browser is told — and it
  // has no `tier` and no `reason`, correctly: a rung is a decision about the
  // picture after the shutter, not something a browser is asked for. The
  // literal below nevertheless packed both in, and the excess-property check
  // that would ordinarily catch that **does not apply to conditionally spread
  // properties**, so it compiled silently. The value then had nowhere to go,
  // and the one call site downstream quietly took only the two fields the
  // driver type admits.
  //
  // Annotating with the type that actually consumes these fields is what makes
  // the same mistake a compile error next time rather than an inert argument.
  const request: CaptureRequestOptions = {
    fullPage,
    ...(input.selector === undefined ? {} : { selector: input.selector }),
    ...(tier === undefined ? {} : { tier }),
    // Carried whenever it was given, rather than only alongside a tier.
    //
    // **A reason passed without a tier is still discarded**, and that is the
    // pipeline's existing rule rather than something introduced here: it
    // records a reason "only ever on the tier that requires it", because a
    // reason attached to a rung nobody had to justify is not evidence of an
    // escalation. Passing it on regardless keeps that decision in the one
    // place that makes it, instead of adding a second, quieter version of it
    // here — the value reaches the rule either way, and this layer does not
    // get to have an opinion about which reasons are worth carrying.
    ...(typeof input.reason === 'string' ? { reason: input.reason } : {}),
  };
  const { lease, tab, expiresAt } = admit(scope, input, 'capture');

  // **A full-page picture of an attached browser is refused as
  // `capture`'s own denial** (§13n, `attached.no_full_page`): it would
  // report regions neither the caller nor the owner pointed at. The
  // session keeps the same refusal as the second door, and the mask half
  // of §7.1's line lives there — it is derived from secret values that
  // the first door has already refused upstream.
  if (fullPage && browserKind(scope, tab.browserId) === 'attached') {
    refuseAttachedOperation(
      scope,
      lease,
      tab,
      'capture',
      'attached.no_full_page',
      'A full-page picture of an attached browser reports regions neither the caller nor the owner pointed at. The lease is pointed at one viewport — capture that, without fullPage.',
      { fullPage: true },
    );
  }

  const secrets = secretScopeFor(
    input.secretResolver,
    receivedSecretNames(scope.db, tab.tabId),
    [],
    {
      db: scope.db,
      adapter: scope.adapter,
      claimId: lease.claimId,
      tabId: tab.tabId,
      sessionId: lease.sessionId,
      browserId: tab.browserId,
    },
  );

  append(scope.db, {
    kind: 'capture',
    outcome: 'allow',
    adapter: scope.adapter,
    claimId: lease.claimId,
    tabId: tab.tabId,
    sessionId: lease.sessionId,
    browserId: tab.browserId,
    detail: { fullPage },
  });

  // Read inside the transaction, where every other read this handler makes
  // happens. It decides the accounting warning only — never a refusal — so
  // reading it here rather than in the closure costs nothing but keeps the
  // store access on the transaction's side of §2.4b.
  const takenBefore = input.artifacts === undefined ? 0 : capturesTakenBy(scope.db, lease.claimId);

  let written: CaptureResult['capture'];
  // Set inside the after-commit closure, read by the getter below — the same
  // arrangement `written` uses and for the same reason: neither value exists
  // until the work has run.
  let compared: ComparisonResult | undefined;
  const artifacts = input.artifacts;
  const compareTo = input.compareTo;

  const work = afterCommitWork(
    scope,
    input,
    tab,
    async (session, page) => {
      if (artifacts === undefined) {
        // A browser but nowhere to put the picture. Taking one and dropping it
        // is precisely the behaviour this handler exists to stop, so the shutter
        // is not pressed at all.
        //
        // **Thrown rather than returned**, and the difference is the honesty of
        // the answer. Returning would leave the closure to run to completion and
        // report `pageDriven: true` — for a call that reached no page, wrote no
        // file and left `captures` empty, which is the precise combination this
        // field exists to make impossible. Throwing takes the same path a
        // browser failure takes: swallowed by the runner (§2.4b), the decision
        // and its ledger row still committed, and the caller told plainly that
        // nothing was driven.
        throw new BrokerError(
          'capture.arguments_consistent',
          'A capture needs somewhere to write the image, and this call supplied a browser without one. No picture was taken.',
        );
      }

      // **The pipeline, not `session.capture` directly.** Reaching the seam here
      // was the defect: it skipped the settle, the downscale to the requested
      // rung, and the write through the artifact store — the only thing that
      // decides where a file may go — and then discarded the bytes. Everything
      // the `captures` row needs comes back as telemetry.
      const taken = await takeCapture(
        { tabs: session, artifacts },
        lease.claimId,
        page,
        {
          fullPage,
          ...(request.selector === undefined ? {} : { selector: request.selector }),
          // **The rung and its justification, which used to stop here.**
          //
          // `request` was built with both a dozen lines above — `tier`
          // validated by `validateCaptureTier`, `reason` carried whenever it
          // was given — and then this call site spread only `fullPage` and
          // `selector`, so both died one line before the pipeline that
          // honours them. Every capture was consequently taken at the default
          // rung no matter what the caller asked for.
          //
          // That is the inert-argument defect `check:argument-reachability`
          // exists to prevent, one layer below where that check looks: its
          // rule is that a declared argument is read *at the bridge*, and
          // `tier` is read there, so the check passed while the value went
          // nowhere. It is worse than the `wait_ms` case that motivated the
          // check, because `tier="max"` charges the caller a written
          // justification first — the caller pays for the escalation, is told
          // it was accepted, and receives the unescalated picture.
          ...(request.tier === undefined ? {} : { tier: request.tier }),
          ...(request.reason === undefined ? {} : { reason: request.reason }),
          ...(secrets === undefined ? {} : { secrets }),
        },
        takenBefore,
      );

      // The row last, describing a file that is already on disk. See
      // `capture-store.ts` for why that order is the rule and not a preference.
      recordCapture(scope.db, lease.claimId, tab.tabId, taken.telemetry);

      // **What the browser produced, and by how much it was shrunk to fit the
      // rung** — present exactly when the two differ.
      //
      // The pipeline has computed `sourceWidth`/`sourceHeight` all along and
      // `captures` has stored them all along; this object simply never passed
      // them on, so the one layer that talks to the caller was the one layer
      // that could not tell a reduced picture from an unreduced one. A
      // `full_page` capture of a long article consequently came back at about
      // sixteen per cent, complete and undistorted and entirely illegible,
      // with nothing in the response saying so.
      const reduction = describeReduction(
        { width: taken.sourceWidth, height: taken.sourceHeight },
        { width: taken.width, height: taken.height },
        taken.tier,
      );

      // ── The repeat, looked up at the moment it becomes one ───────────────
      //
      // **After `takeCapture`, because the URL is not known before it.** The
      // address that identifies the view is the one the page settled on, which
      // exists only once the picture has been taken — so this cannot be hoisted
      // up beside `takenBefore` however much it would look tidier there.
      //
      // **Its own capture is excluded by id, not by ordering.** `recordCapture`
      // above has already written this capture's row, so a query scoped only by
      // URL and viewport would match the capture that triggered it and report
      // every capture as a repeat of itself. Passing the id makes that
      // impossible rather than making the order of these two statements a thing
      // a later edit has to preserve without being told.
      //
      // Read outside the arbitration transaction and after the commit, like the
      // row write above: it is a local `SELECT` on the connection already in
      // hand, decides nothing, and can refuse nothing (§2.4b).
      const priorView = priorCaptureOfSameView(
        scope.db,
        lease.claimId,
        { url: taken.telemetry.url, viewportWidth: taken.telemetry.viewportWidth },
        taken.captureId,
      );

      written = {
        captureId: taken.captureId,
        path: taken.path,
        width: taken.width,
        height: taken.height,
        bytes: taken.bytes,
        // Echoed on every capture, reduced or not, because "what did the page
        // actually measure" is a fact a caller may want either way — and
        // because a field that appears only on the bad case is a field nobody
        // learns to read.
        sourceWidth: taken.sourceWidth,
        sourceHeight: taken.sourceHeight,
        tier: taken.tier,
        // ── The four §3.11 promised and this object dropped ────────────────
        //
        // Every one of these was already computed by the pipeline and sitting
        // on `taken`; nothing here recomputes anything. That is the whole
        // shape of the defect, and it is the third time this exact one has
        // been fixed on this object (`sourceWidth`/`sourceHeight`/`tier` were
        // PR #85's). The conformance case in `adapter/conformance/cases.ts` is
        // what now holds it closed, because naming the fields there is the one
        // check that walks from §3.11's promise to the code populating it.
        estimatedTokens: taken.estimatedTokens,
        capturesThisLease: taken.capturesThisLease,
        // Conditional exactly as the pipeline emits them, and for the reason
        // `reduced` below is conditional: presence is the signal. `escalation`
        // is absent on an already-escalated capture, and `warning` is absent
        // below the threshold.
        ...(taken.escalation === undefined ? {} : { escalation: taken.escalation }),
        ...(taken.warning === undefined ? {} : { warning: taken.warning }),
        // Absent when nothing was shrunk. Its **presence** is the signal, which
        // is why it is not a `scale: 1` that a caller would learn to skip.
        ...(reduction === undefined ? {} : { reduced: reduction }),
        compareHint: `to diff a later capture against this one, pass compare_to: ${taken.captureId}`,
        // Present only on a genuine repeat, which is what makes it a signal
        // rather than another line to skip — the failure mode of the hint it
        // sits beside.
        ...(priorView === undefined
          ? {}
          : {
              repeatOf: {
                captureId: priorView,
                hint:
                  `you have already captured this page at this width during this lease. ` +
                  `To see only what changed — a few hundred tokens rather than the ~90,000 ` +
                  `an image costs to read — take this capture again with ` +
                  `compare_to: ${priorView}. This picture was still taken and is still ` +
                  `yours to open if you need to look.`,
              },
            }),
      };

      // ── The diff, when one was asked for (§3.11, §1.9) ──────────────────
      //
      // **Here, and not one line earlier.** Three separate rules put it at this
      // exact point and they agree:
      //
      // 1. §2.4b — never browser I/O inside the arbitration transaction. This
      //    whole closure is after-commit, so the shutter above already obeyed
      //    that. The comparison itself is arithmetic over two decoded images
      //    and some file writes: no browser, no seam method, nothing that could
      //    reintroduce the thing that rule forbids.
      // 2. §1.7 order — the `captures` row is written above, *before* this
      //    runs, because the comparison names that capture as its source and a
      //    row referencing one that does not exist yet is a foreign key waiting
      //    to fail.
      // 3. `capture.no_diff_dependency` (§7.3) — the direction still runs one
      //    way. This module reads the diff feature; the diff feature does not
      //    read this. `takeCapture` was handed no comparison argument and
      //    returned before any of this was considered, so the pipeline remains
      //    a module that could be built with the diff feature deleted.
      //
      // **Nothing here can fail the capture.** `runComparison` throws only on a
      // programming mistake and returns an explanation for every caller-caused
      // failure, so a diff that cannot run leaves `written` exactly as it is
      // above and the caller still gets its picture — which is §3.11's rule that
      // an optional argument may not withhold the thing it is optional on.
      if (compareTo !== undefined) {
        const source = captureSource(scope.db, artifacts);
        const justTaken = {
          id: taken.captureId,
          claimId: lease.claimId,
          path: taken.path,
          kind: taken.telemetry.kind,
          width: taken.width,
          height: taken.height,
        };
        // The earlier claim the caller proved is its own, if it presented a
        // key for one. Resolved here rather than inside the comparison
        // because `db.import_isolated` (§7.3) keeps the store in the service
        // layer, and because this is where the handle is.
        //
        // A key that matches nothing yields `null` and therefore an empty
        // set, which is the same position a caller who presented no key is in
        // — so a wrong key is not a distinguishable outcome, and probing with
        // guessed keys tells an attacker nothing it did not already know.
        const provenClaimId =
          input.compareToKey === undefined || input.compareToKey.length === 0
            ? null
            : claimIdForKey(scope.db, input.compareToKey);

        compared = await runComparison({
          capture: justTaken,
          ...(provenClaimId === null ? {} : { provenClaimIds: new Set([provenClaimId]) }),
          // **Read back through the seam rather than kept from the pipeline.**
          // `takeCapture` returns `bytes` as a *file size*, not the image, and
          // deliberately so — §3.11 is emphatic that a capture result carries
          // "a path, the dimensions … **Never the image**", and `CaptureResult`
          // has no field that could hold pixels. So the bytes are read from the
          // file just written, through `ArtifactStore.resolve` — the single
          // implementation that refuses a path escaping the root in either
          // namespace. Reading the file directly would have meant a second
          // resolver, and the second one is the one missing a case.
          captureBytes: await source.readBytes(justTaken),
          targetCaptureId: compareTo,
          source,
          settings: input.diffSettings ?? DEFAULT_DIFF_SETTINGS,
          artifacts,
          // The row is written through the same handle every other write in
          // this closure uses, so a comparison and the capture it describes
          // cannot end up in different states of the store.
          writeRow: (row) => insertComparison(scope.db, row),
        });
      }
    },
    lease.claimId,
  );

  return {
    value: withPageDriven(
      {
        claimId: lease.claimId,
        tabId: tab.tabId,
        expiresAt,
        fullPage,
        // A getter for the same reason `pageDriven` is one: the value is not
        // known until the after-commit work has run, and a copy taken here
        // would always be absent.
        get capture() {
          return written;
        },
        // A getter for the same reason `capture` is one. Stays `undefined`
        // when no diff was asked for, which is what distinguishes "you did
        // not ask" from a comparison that ran and found nothing.
        get comparison() {
          return compared;
        },
      },
      work,
    ),
    afterCommit: work.afterCommit,
  };
}

export interface TabReplaceInput {
  readonly key: string;
  readonly tabId: string;
  readonly session?: SessionSource;
}

export interface TabReplaceResult {
  readonly claimId: string;
  /** The tab that was given up. */
  readonly previousTabId: string;
  /** The tab that replaced it, reserved by this call. */
  readonly tabId: string;
  readonly expiresAt: string;
  /**
   * Whether a browser was reached, with the same meaning as
   * {@link TabOperationResult.pageDriven} and declared separately only
   * because this result does not extend that base.
   *
   * **It matters more here than anywhere else**, which is why it is repeated
   * rather than left off as an exception. The other five verbs leave nothing
   * behind when no session is supplied; this one exchanges the tab in the
   * store regardless. With no browser the surrendered page is never closed
   * and the replacement is never opened, so the lease comes back holding a
   * fresh tab identifier whose row is still `opening` with no page under it. A caller
   * told only that the swap succeeded would believe it now had a clean page.
   */
  readonly pageDriven: boolean;
}

/**
 * `tab_replace` (§3.11) — give up this lease's tab and take a fresh one.
 *
 * ── Why this is one operation and not a release followed by a claim ─────
 *
 * A lease is one tab (§2.3), so a caller wanting a clean page has to give up
 * the one it has. Doing that as two calls means dropping to zero tabs in
 * between — at which point the capacity it just freed is fair game for
 * whoever is at the front of the queue, and a caller tidying up its own page
 * can lose its lease for doing so. Inside one transaction the count never
 * dips, and nothing can be promoted into the gap because there is no gap.
 *
 * Closing the tab being given up is after-commit work, like every other
 * close: the row goes to `closing` inside the transaction, which is §1.4's
 * honest representation of *the tool was asked and has not answered*, and a
 * tab that does not close is a leaked tab rather than a leaked lease.
 */
export function decideTabReplace(
  scope: ArbitrationScope,
  input: TabReplaceInput,
): ArbitrationOutcome<TabReplaceResult> {
  const { db, adapter } = scope;
  const { lease, tab, expiresAt } = admit(scope, input, 'tab_closing');
  const browser = tab.browserId;

  // Out first, in second, both inside the one transaction. The order matters
  // only for the ledger reading sensibly; the count never changes, because
  // the reservation is written before the commit that would have let anyone
  // else see the tab go.
  //
  // **Which state the tab goes out through is not this operation's rule to
  // invent**, and writing it here was a real defect the schema caught: a tab
  // still `opening` has no page, and moving one to `closing` asserts an
  // outstanding round trip that nobody is coming to answer — which the
  // `(state = 'opening') = (driver_tab_id IS NULL)` constraint refuses
  // outright. `updateSweptTabs` is the one place that rule is written, it is
  // exported precisely so the sweep and release cannot spell it differently,
  // and this is the third caller that needs exactly it. What comes back is
  // the subset a browser still owes an answer about.
  const pendingCloses = updateSweptTabs(
    db,
    [{ tabId: tab.tabId, claimId: lease.claimId, browserId: browser }],
    scope.swept.sweptAt,
  );
  append(db, {
    kind: 'tab_closing',
    outcome: 'allow',
    adapter,
    claimId: lease.claimId,
    tabId: tab.tabId,
    sessionId: lease.sessionId,
    browserId: tab.browserId,
    detail: { givenUpFor: 'a fresh tab', pageToClose: pendingCloses.length === 1 },
  });

  const replacementId = reserveTab(db, lease.claimId, browser);
  append(db, {
    kind: 'tab_opening',
    outcome: 'allow',
    adapter,
    claimId: lease.claimId,
    tabId: replacementId,
    sessionId: lease.sessionId,
    browserId: tab.browserId,
    detail: { takenOverFrom: tab.tabId },
  });

  const source = input.session;

  // **The same live answer the other five verbs give, not a second spelling of
  // it.** This handler cannot use `afterCommitWork` — its work closes one page
  // and opens another rather than driving one, so it does not take that
  // helper's shape — and the previous arrangement answered `source !==
  // undefined` here instead. That was a *second* computation of a field whose
  // whole value is that it is computed once: correct while nothing supplied a
  // session, and a prediction the moment something did.
  //
  // It matters more here than anywhere else, for the reason
  // {@link TabReplaceResult.pageDriven} gives: this verb exchanges the tab in
  // the store regardless, so a caller told the swap succeeded believes it holds
  // a clean page. If the browser could not be reached, it holds a fresh
  // identifier over a row that is still `opening` with nothing under it.
  //
  // So the flag is declared here and written by the closure below, and the
  // field is composed by {@link withPageDriven} — the same function the other
  // five go through, which is what stops the two answers drifting.
  let driven = false;
  // Carried for the same reason and by the same rule as in
  // {@link afterCommitWork}: the fact that the swap did not reach a browser is
  // not actionable on its own. This verb addresses no element, so the stale
  // reference case cannot arise here — what it reports is a browser that could
  // not be reached or a page that would not open.
  let notDrivenReason: string | undefined =
    source === undefined
      ? 'This build has no browser to drive: the tab was exchanged in the store, but no page was opened for it.'
      : undefined;
  const work: ScheduledWork = {
    get pageDriven() {
      return driven;
    },
    get notDrivenReason() {
      return notDrivenReason;
    },
    afterCommit:
      source === undefined
        ? []
        : [
            async () => {
              try {
                const session = await source(browser);
                // The tab being given up is closed first, and only if a page
                // was ever opened for it. If it will not close it is a leaked
                // tab; the fresh one is owed either way, and making it wait on
                // a page that is refusing to die is how one stuck close turns
                // into a lease with no tab at all.
                // At most one, and empty when no page was ever opened for this
                // tab — in which case there is nothing to ask a browser about
                // and the row is already `closed`.
                if (pendingCloses.length > 0 && tab.driverTabId !== null) {
                  try {
                    await session.closeTab({ browser, driverTabId: tab.driverTabId });
                  } catch {
                    // Best effort (§2.4b). The row stays `closing`, which is
                    // what the administrative clear-a-leaked-tab operation
                    // selects on.
                  }
                }
                const opened = await session.openTab();
                // Recorded on its own connection-free path: this runs after the
                // commit, so it opens its own short write rather than
                // reaching back into a transaction that is gone.
                recordTabOpened(scope.db, replacementId, opened.driverTabId);
                // Last, for the same reason it is last in `afterCommitWork`: a
                // throw above leaves this false, so a browser that failed
                // partway through reports the page as not driven.
                driven = true;
              } catch (error) {
                // Recorded and rethrown unchanged, so the runner's swallow
                // (§2.4b) still governs what a failure costs.
                notDrivenReason =
                  error instanceof BrokerError
                    ? `${error.rule}: ${error.message}`
                    : error instanceof Error
                      ? error.message
                      : String(error);
                throw error;
              }
            },
          ],
  };

  return {
    value: withPageDriven(
      {
        claimId: lease.claimId,
        previousTabId: tab.tabId,
        tabId: replacementId,
        expiresAt,
      },
      work,
    ),
    afterCommit: work.afterCommit,
  };
}
