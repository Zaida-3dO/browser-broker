/**
 * The seam between the service and whatever actually drives a browser.
 *
 * Everything in this file is types and constants. There is no automation
 * library behind it yet and no runtime dependency added for it — row #20
 * brings the real implementation, and rows #21 through #24, #53, #54 and #56
 * fill in the operations declared here. What lands now is the shape those
 * rows plug into, and a fake that satisfies it (`fake.ts`).
 *
 * ── Why the interface is worth its own row ──────────────────────────────
 *
 * `DECISIONS.md` §5: *a guard that returns "denied" after the tab already
 * opened is worse than no guard*, because it reports a refusal that did not
 * happen and everything downstream believes it. A rejection test that only
 * asserts the response cannot tell those two apart. So the seam exists to be
 * faked, and the fake exists to make *nothing happened* an assertable claim.
 * That is why this row comes before the real driver rather than after it.
 *
 * ── What this shape enforces, and what it merely encourages ─────────────
 *
 * Worth stating exactly, in the manner `transaction.ts` states its own
 * bypasses, because the difference is where a later row will get hurt:
 *
 * **Structural — the compiler refuses these.**
 *
 * - **A browser's *kind* is one of three, and there is no fourth.**
 *   {@link BrowserKind} is a union of three string literals, and the store
 *   enforces the same thing with a check constraint (schema step nine,
 *   widened by step twelve), so the code that talks to browsers agrees with
 *   the database by construction.
 *
 *   **What is not structural, said plainly rather than left to be
 *   discovered:** the *number* of browsers. `DECISIONS.md` §13i makes the
 *   configured browsers a bounded list per kind read from the environment,
 *   and a set that is not known until a spawn starts cannot be a type. The
 *   bound is enforced — by
 *   `src/config/environment.ts`, which refuses a list over its cap and names
 *   the entries — but **it is enforced at startup rather than by the
 *   compiler**, and a reader who assumes otherwise will look for a guarantee
 *   in the wrong place.
 * - **No operation takes a list of tabs.** Every member of
 *   {@link TabOperations} is singular, because a lease is one tab (§2.3) and
 *   `SCHEMA.md` §3.1 puts it plainly: there was never more than one to list.
 *   There is no plural close and no "close all my tabs" to write.
 * - **A tab is closed through the handle for that tab.** {@link TabHandle} is
 *   what {@link BrowserSession.openTab} returns, so closing one requires
 *   already holding it.
 *
 * **Conventional — this shape makes the wrong thing awkward and nothing
 * more.** Say so rather than implying otherwise:
 *
 * - **`browser_scoped.never` is not enforced here.** No method on
 *   {@link BrowserSession} closes, kills, restarts or reaps a browser, so
 *   there is no browser-scoped destructive call to reach for and adding one
 *   would be a visible new method on a documented seam rather than an
 *   argument slipped into an existing call. That is deliberately as far as it
 *   goes: an implementation of this interface holds a live connection to a
 *   browser, and nothing in a type signature can stop the module that holds
 *   it from doing something else with it. `SCHEMA.md` §7.3 makes
 *   `browser_scoped.never` a **build rule** for exactly that reason, and the
 *   rule is checked against the agent surface, which this is not. Do not read
 *   the absence of a close-browser method as the guarantee; it is the easy
 *   path pointing the right way.
 * - **Adoption is a protocol, not a constructor.** {@link BrowserDriver}
 *   offers {@link BrowserDriver.attach} and {@link BrowserDriver.coldStart}
 *   as separate calls because they are separate acts with different risks
 *   (§1.2a), and nothing here forces a caller to try the first before the
 *   second. Row #54 arbitrates which one a given caller performs, in the
 *   store, in the same transaction that arbitrates claims. **The ordering
 *   rule lives there, not in this file.**
 * - **Nothing here keeps browser work out of the arbitration transaction.**
 *   Every operation is `async`, and `SCHEMA.md` §2.4b's rule is that none of
 *   them is reachable from inside a transaction. What makes that the path of
 *   least resistance is `transaction.ts`'s `afterCommit`, which already takes
 *   the collect-inside-act-outside shape; what makes it checkable is the
 *   `arbitration.no_browser_io` build rule (§7.3). This file cannot do either
 *   job, and a comment claiming it did would be the kind of false assurance
 *   §7.3 exists to replace.
 */

import type { ResolvedSecret, SecretFieldKind } from '../secrets/resolver.ts';

/**
 * One browser, by the name it was configured under.
 *
 * `SCHEMA.md` §1.2: a browser is **regular** — persistent, signed in by a
 * person — or **private** — ephemeral, signed in to nothing; since schema step
 * twelve, also **attached** — the operator's own browser, reached read-only
 * through the attach relay, never launched or closed by this service. Which
 * one a given browser is, is its {@link BrowserKind}; what it is *called* is
 * configuration, and the default configuration names them after their kinds.
 *
 * ── Why this is `string` rather than a union of the configured names ────
 *
 * It cannot be a union: the names are read from the environment at the start
 * of a spawn (`DECISIONS.md` §13i), so they are not knowable when this file
 * is compiled. What the type still buys is that a browser identifier is a
 * distinguishable thing in a signature rather than an anonymous string, which
 * is what stops a lease key or a tab identifier being passed where a browser
 * belongs by anything reading the code.
 *
 * **The bound lives elsewhere, and it is worth being exact about where.**
 * A browser beyond the cap is refused at the two places that can see the
 * configured set — `src/config/environment.ts`, which refuses a list longer
 * than its cap and names the entries, and the claim path, which refuses a
 * name no configured browser has. Neither of those is the compiler, and
 * saying so is the point: the ceiling is enforced, and it is not enforced
 * *here*.
 */
export type BrowserId = string;

/**
 * What a browser **is**, as against what it is called.
 *
 * Total, and enforced by the store's own check (schema step nine, widened by
 * step twelve): every browser is one of these three and there is no fourth.
 * This is the property the rest of the design branches on — a clean-room
 * browser launches against an ephemeral profile, a signed-in one does not,
 * §5.5.1's sign-in is a claim over a persistent profile, and an attached
 * browser belongs to a person: this service never launches it, never closes
 * it, and never writes to it.
 *
 * It is a separate type from {@link BrowserId} because a configured name like
 * `checkout` carries no kind in the word. §1.2's *"whether a browser uses a
 * persistent profile is a property of which browser it is"* was true while
 * the name was one of two literals; once a name is free, the property has to
 * be written down or it is enforced nowhere.
 */
export type BrowserKind = 'regular' | 'private' | 'attached';

/** Every kind, in a fixed order, for anything that has to visit each. */
export const BROWSER_KINDS: readonly BrowserKind[] = ['regular', 'private', 'attached'];

/**
 * The browsers the default configuration names, in a fixed order.
 *
 * **The default set, never the permitted set.** Anything deciding what a
 * particular installation actually has must read the configured lists or the
 * store; this is what an installation that has set nothing runs, and it is
 * what fixtures and the fake driver stand up when no configuration is in
 * play. Reading it as the permitted set is the mistake this sentence exists
 * to prevent.
 */
export const DEFAULT_BROWSER_IDS: readonly BrowserId[] = ['regular', 'private'];

/**
 * **Which browser to claim, in one sentence** (`SCHEMA.md` §1.2, §3.2, row
 * #66).
 *
 * ── Why this string exists, rather than the guidance being written twice ──
 *
 * §3.2 requires the same guidance in two places: **the tool's description
 * text**, which is the only surface a calling agent reliably reads, and **the
 * claim refusal**, because a caller re-reading a refusal is a caller
 * re-making this decision. Two hand-written copies drift, and the copy that
 * goes stale is the one nobody is looking at.
 *
 * ── Why the guidance is needed at all ───────────────────────────────────
 *
 * **Measured: 25 sessions seeded authentication into an isolated browser
 * while the signed-in browser sat unused** — doing by hand, unreliably, the
 * one thing that browser exists to provide. Nothing in this design assigns a
 * kind of caller to a browser; it is a per-claim choice, and nothing told
 * callers how to make it. **A capability nobody finds is worth what an absent
 * capability is worth.**
 *
 * ── The caveat travels with it, and that is not optional ────────────────
 *
 * **Tabs in one browser share its cookie jar.** Two callers in the same
 * browser are clean-room relative to every other browser and **relative to
 * nothing else** — not to each other. That is right for reviewing an
 * authenticated surface, where every caller wants the same identity and wants
 * it to be the real one, and **wrong for exercising two identities at once in
 * one browser**.
 *
 * Two identities at once is what a second configured browser is for
 * (`DECISIONS.md` §13i), and the guidance says so rather than leaving it to
 * be discovered from a test that mysteriously sees the wrong account.
 *
 * Stating the caveat in the same breath is the whole point: guidance that
 * sent callers to the signed-in browser without it would trade one silent
 * failure for another.
 *
 * ── The default makes this string carry more, not less ──────────────────
 *
 * `browser` is optional, and an unstated one resolves to the first signed-in
 * browser (§3.2, `DECISIONS.md` §13i). **That is an argument for this text
 * being more load-bearing rather than less**, and it is worth saying because
 * the opposite reading is the tempting one. A caller that states nothing
 * never sees the unknown-browser refusal, so the refusal stops being a place
 * the caveat can reach it — and the default routes *more* traffic into one
 * shared cookie jar, which is the exact condition the caveat is about. This
 * is where a caller learns it or does not learn it at all.
 *
 * ── Kept short on purpose ───────────────────────────────────────────────
 *
 * §3.1: **surface area is a standing tax.** This text sits in a connected
 * session's context on every turn, so it is the shortest wording that still
 * carries the choice and its caveat. It is not an essay and must not become
 * one.
 */
export const BROWSER_CHOICE_GUIDANCE =
  'Omit this and you get the first signed-in browser, which is what most work wants. ' +
  'Pass "private" for genuinely-fresh-visitor work — first-visit behaviour, an ' +
  'undismissed banner, a consent prompt as a stranger sees it — or a configured ' +
  'browser name to pick that one exactly. Tabs in one browser share its cookie jar, ' +
  'so callers in the same browser are isolated from other browsers but not from each ' +
  'other: for two identities at once, claim two differently-named browsers rather than ' +
  'two tabs in one. An "attached" browser is the operator\'s own, read-only — claim ' +
  'it only if you were told to.';

/**
 * Whether a browser draws a window.
 *
 * Carried on the seam rather than left to the implementation because it is
 * load-bearing for the keeper tab (#56), and the reason is measured: closing
 * the final tab leaves a **headless** browser alive and kills a **headed**
 * one within about half a second (`SCHEMA.md` §3.15). The signed-in browser
 * is headed, so the behaviour a keeper tab prevents is real for it and absent
 * for the other — and a test that cannot see which mode it is running in
 * cannot assert the difference.
 */
export type BrowserMode = 'headed' | 'headless';

/**
 * Where a browser can be reached, as the browser itself recorded it.
 *
 * **A claim, never a proof** (`SCHEMA.md` §1.2c). Verified: after the browser
 * was killed outright the record was still present, still readable and still
 * naming a port that answered nothing. So nothing may attach on the strength
 * of this alone — and `browserUuid` is why the check is not merely "does the
 * port answer": ports are reused, so a stale record plus an unrelated process
 * that was handed the same port reads as a successful match against the
 * number alone.
 *
 * Row #53 is the row that reads one of these and checks it. It lands here now
 * so the shape #20 writes and #53 verifies is one shape rather than two.
 */
export interface DiscoveryRecord {
  /** The address the browser wrote down for itself. */
  readonly endpoint: string;
  /**
   * The browser's own identifier for itself, read from it when it was
   * adopted. Absent on a record that has been read off disk but not yet
   * checked against a live browser — which is the ordinary state of one.
   */
  readonly browserUuid?: string;
}

/**
 * What a caller learns about a browser without driving it.
 *
 * `pid` is the isolation fact (`SCHEMA.md` §1.2): the service acts on the
 * processes it has recorded and on nothing else, so a browser somebody else
 * is running is never inspected and never touched.
 */
export interface BrowserDescription {
  readonly browser: BrowserId;
  readonly mode: BrowserMode;
  readonly pid: number;
  readonly discovery: DiscoveryRecord;
}

/**
 * A handle to one tab. The unit of capacity and the unit of ownership.
 *
 * The identifier here is the **driver's** name for the tab —
 * `tabs.driver_tab_id` in `SCHEMA.md` §1.4 — and it is **never returned to a
 * caller on any surface**. Callers hold the opaque `tabs.id`, and the mapping
 * between the two is row #21's. Keeping the driver's name inside this type is
 * what stops it leaking outward by accident: nothing above the service layer
 * ever holds one of these.
 */
export interface TabHandle {
  readonly browser: BrowserId;
  readonly driverTabId: string;
}

/** Where a navigation ended up, which is not always where it was pointed. */
export interface NavigationResult {
  /** The address after redirects. */
  readonly url: string;
  readonly title: string;
  /** Null when the navigation produced no response to have a status from. */
  readonly status: number | null;
}

/**
 * One page verb.
 *
 * `SCHEMA.md` §3.8's fixed list, plus the three argued for there: `resize`
 * (#61), `emulate` (#62) and `dialog` (#63). Named here as a closed union so
 * that the refusal §3.8 owes — the one that **lists every action by name** —
 * has a single source to list from, and so a row adding a verb has one place
 * to add it. `SCHEMA.md` §3.13 keeps `bringToFront` off this list
 * deliberately, and `foreground.never_moved` (§7.3) is the build rule that
 * keeps it off.
 *
 * **`fill_form` and `drag` are row #64's, and their measurements are
 * opposite.** Batch fill was measured at **78 calls across 35 sessions** and
 * is ordinary; **drag and drop measured zero calls across 2,007 transcripts**
 * over a month — not "few", none. #64 folds the second in at low priority
 * with that number recorded rather than splitting it out to hide the
 * asymmetry, so that if it turns out to matter it arrives with the number to
 * argue against. `drag` is **in-page, element to element**: it takes two
 * references from the same snapshot, and there is no file-from-the-desktop
 * shape here, because a lease is a tab and the desktop is not in it.
 */
export type PageAction =
  | 'click'
  | 'type'
  | 'fill'
  | 'press'
  | 'select'
  | 'hover'
  | 'check'
  | 'scroll'
  | 'resize'
  | 'emulate'
  | 'dialog'
  | 'fill_form'
  | 'drag'
  | 'upload';

/** Every action, in the order §3.8 lists them, for a refusal that names them all. */
export const PAGE_ACTIONS: readonly PageAction[] = [
  'click',
  'type',
  'fill',
  'press',
  'select',
  'hover',
  'check',
  'scroll',
  'resize',
  'emulate',
  'dialog',
  'fill_form',
  'drag',
  'upload',
];

/**
 * A viewport, in device-independent pixels (`resize`, #61).
 *
 * **Two numbers rather than a string, and that is the whole reason this type
 * exists.** The obvious alternative is to carry the size in the generic
 * `value` field as something like `"1280x720"` — and it would work, and it
 * would move the parse into every implementation of this seam, each free to
 * disagree about the separator, about whitespace, and about what a negative
 * number means. A viewport is two integers; carrying it as two integers means
 * a driver receives what the caller meant rather than a string it has to
 * re-derive. **The bounds are still row #61's** — a type says these are
 * numbers, not that they are sane ones.
 */
export interface Viewport {
  readonly width: number;
  readonly height: number;
}

/**
 * The media preferences a page renders against (`emulate`, #62).
 *
 * `SCHEMA.md` §3.8's table, one field each, **and every one is optional
 * independently** — a caller switching to dark mode is not thereby saying
 * anything about motion or contrast, and a shape that made it say something
 * would silently reset a preference the caller had set on a previous call.
 * Row #62 refuses the empty case, because an emulate that names no preference
 * is a call that means nothing.
 *
 * These are unreachable from inside the page (§3.8, §3.10) — the same gap
 * `resize` has, and the reason 19 measured calls are enough. An expression can
 * read which preferences are in force and cannot set one; a page's own theme
 * switch exercises **the page's state rather than what the browser reports**,
 * and what the browser reports is precisely the code path a dark-mode review
 * exists to check.
 *
 * ── They do not live in the browsing context, and the difference is felt ──
 *
 * Unreachable from the page is not the same as durable on the tab, and reading
 * the first as the second is what left `emulate` reporting a success whose
 * effect a later call could not see. A preference is set through CDP's
 * `Emulation.setEmulatedMedia`, **an override scoped to the connection that
 * issued it** — so the tab and the page both outlive it and the binding does
 * not. Measured: a separate process reading the same never-reloaded tab sees
 * the preference gone.
 *
 * This is where `emulate` and `resize` part company, despite the identical
 * call shape. `setViewportSize` changes browser-side state that survives the
 * connection; **there is no browser-side home for a media preference**, so
 * making this one behave like that one is not an available option. The service
 * is daemonless (§1.0), so the connection is the process, and a caller that
 * emulates in one invocation and looks in the next sees nothing. An `emulate`
 * result therefore carries `emulationScope` saying so — see
 * `service/operations/pages.ts` and `DECISIONS.md` §13l.
 */
export interface MediaPreferences {
  /** `light`, `dark`, or the no-preference state. */
  readonly colourScheme?: 'light' | 'dark' | 'no-preference';
  /** Whether the page is told a person prefers less animation. */
  readonly reducedMotion?: 'reduce' | 'no-preference';
  /** Whether a high-contrast colour override is in force. */
  readonly forcedColours?: 'active' | 'none';
}

/**
 * How to answer a native dialog (`dialog`, #63).
 *
 * **Here on consequence rather than frequency.** Measured at 8 calls, which
 * on frequency alone earns nothing — but a native dialog **blocks the tab it
 * belongs to**, and nothing else in that tab answers while it is up: not a
 * navigation, not an action, not a capture, not an evaluation. So a caller
 * that trips one holds a lease it cannot use and pays for it until the
 * lifetime expires, and its only exit is to burn the lease. That is a
 * capacity failure wearing a convenience failure's clothes (§3.8).
 */
export interface DialogResponse {
  /** Accept it, or dismiss it. */
  readonly accept: boolean;
  /**
   * What to type into a prompt before accepting. Meaningless on a dialog that
   * takes no text, and row #63 refuses it alongside a dismissal — supplying
   * text and then dismissing describes two different intentions at once.
   */
  readonly promptText?: string;
}

/** One field and what to put in it (`fill_form`, #64). */
export interface FormField {
  /** An element reference taken from a snapshot. */
  readonly ref: string;
  readonly value: string;
}

/**
 * What an action needs, **as a discriminated union over the verb**.
 *
 * ── Why this is a union rather than one interface of optional fields ────
 *
 * A single flat interface carrying `ref?` and `value?` for every verb would
 * leave *"which fields does this verb require"* entirely to a run-time guard.
 * The verbs are what make that the wrong trade: `resize` needs two numbers,
 * `emulate` needs three independent enums, `dialog` needs a boolean and a
 * string, `fill_form` needs a list and `drag` needs a **second** reference.
 * One flat interface holding all of that gives every verb eight optional
 * fields and makes *"which of these matter for this verb"* a thing to look up
 * rather than a thing to read.
 *
 * **So the compiler refuses the nonsense combinations, and row #22's guard
 * refuses the ones it cannot see.** Those are different sets and the
 * difference is worth stating rather than implying:
 *
 * - **Structural.** A `resize` carrying an element reference does not
 *   type-check; nor does a `click` carrying a viewport, a `dialog` carrying a
 *   list of fields, or a `drag` with only one end. The member for each verb
 *   names exactly its own arguments and no others.
 * - **Conventional, and left to the guard.** Nothing here stops a width of
 *   zero, a negative height, an empty reference string, an `emulate` naming
 *   no preference, an empty field list or a `drag` whose two references are
 *   the same element. **Every one of those type-checks**, and every one is a
 *   refusal row #22 or the row that owns the verb owes. A type says what
 *   shape a value has; it does not say the value is sensible, and reading the
 *   absence of these checks here as their absence everywhere is the mistake
 *   this paragraph exists to prevent.
 *
 * **Anything arriving from outside the process is `unknown` until a guard has
 * looked at it.** A caller's arguments reach this type by being validated
 * into it, never by being asserted into it — a cast at the boundary makes the
 * whole union decorative, because the compiler is then checking a claim the
 * boundary made up rather than a fact anybody established.
 */
/**
 * The most files one upload carries.
 *
 * This is a file-attachment verb, not a bulk-transfer channel, and the bound
 * is what stops the second reading from becoming available by accident. Real
 * multi-file forms take a handful.
 */
export const MAX_UPLOAD_FILES = 8;

/** The largest single file an upload carries. Generous for a document or an image. */
export const MAX_UPLOAD_FILE_BYTES = 10 * 1024 * 1024;

/**
 * The largest one upload carries in total.
 *
 * Separate from the per-file cap so that eight files at the per-file maximum
 * cannot become eighty megabytes. The bytes are held in the process that
 * arbitrates every lease, so an unbounded upload is a machine-wide outage
 * rather than a slow call.
 *
 * ── Why the three limits live on the seam ───────────────────────────────
 *
 * They are read from two sides that must not import one another: the
 * validator refuses the count before a lease is admitted, and the resolver
 * refuses the sizes while reading. The resolver already imports this file for
 * {@link UploadFile}, and the validator already imports it for
 * {@link ValidatedAction}, so the numbers sit where both can reach them
 * without a cycle — and where an implementer of the seam can see what a
 * driver will and will not be handed.
 */
export const MAX_UPLOAD_TOTAL_BYTES = 25 * 1024 * 1024;

/**
 * One file on its way into a page: a name, a type, and the bytes.
 *
 * **Declared on the seam rather than in `src/uploads/resolve.ts`, which is
 * what produces it.** The dependency has to point this way round: the
 * resolver imports `PageRefusal` from the service layer, which imports this
 * file, so a seam that imported the resolver would close a cycle. Beyond
 * avoiding that, it is the right home — this is the shape a *driver* is
 * handed, and the driver seam is where what a driver is handed is written
 * down. The resolver is one producer of it and should not be the only place
 * an implementer of this seam can learn what arrives.
 */
export interface UploadFile {
  /**
   * The file's name as the page will see it. A basename: the resolver strips
   * any directories before this point, because a caller's directory layout is
   * not something a web page has any business being told.
   */
  readonly name: string;
  /** What the page is told the file is, derived from the extension. */
  readonly mimeType: string;
  /** The contents, already read and already size-checked. */
  readonly bytes: Uint8Array;
}

export type ActionRequest =
  | {
      /**
       * The verbs that address one element and take no value: `SCHEMA.md`
       * §3.8's ordinary page verbs, minus the ones that need something typed.
       */
      readonly action: 'click' | 'hover' | 'check';
      /** An element reference taken from a snapshot. */
      readonly ref: string;
    }
  | {
      /** The verbs that address one element **and** need a value. */
      readonly action: 'type' | 'fill' | 'select';
      readonly ref: string;
      readonly value: string;
    }
  | {
      /**
       * A key press. Addresses an element optionally — a press with no
       * reference goes to whatever the page has focused, which is the
       * ordinary way a caller sends a key to a page rather than to a field.
       */
      readonly action: 'press';
      readonly ref?: string;
      /** The key's name. */
      readonly value: string;
    }
  | {
      /**
       * Scroll. The reference is optional for the same reason `press`'s is:
       * with one, the named element is scrolled into view; without one, the
       * page is.
       */
      readonly action: 'scroll';
      readonly ref?: string;
    }
  | {
      /** #61. Set the tab's viewport. Addresses no element — it is not in the page. */
      readonly action: 'resize';
      readonly viewport: Viewport;
    }
  | {
      /** #62. Set media preferences. Addresses no element, for the same reason. */
      readonly action: 'emulate';
      readonly preferences: MediaPreferences;
    }
  | {
      /** #63. Answer or dismiss a native dialog. Addresses no element — it is not in the page either. */
      readonly action: 'dialog';
      readonly response: DialogResponse;
    }
  | {
      /** #64. Several fields in one call, measured at 78 calls across 35 sessions. */
      readonly action: 'fill_form';
      readonly fields: readonly FormField[];
    }
  | {
      /**
       * #64. Element to element, in the page. **Measured at zero calls**, and
       * folded in at low priority with that number recorded.
       */
      readonly action: 'drag';
      /** What is being dragged. */
      readonly ref: string;
      /** Where it is being dragged to. Both come from the same snapshot. */
      readonly targetRef: string;
    }
  | {
      /**
       * Put files into a file input.
       *
       * **The one interaction that is not reachable by dispatching an event
       * from inside the page**, by browser security design — which is what
       * distinguishes it from the other thirteen verbs, for which `act` is
       * ergonomics over something an expression could also do.
       *
       * ── The files are BYTES, and that is the seam's decision ────────────
       *
       * This request carries the file's contents, not a name for the driver
       * to go and read. By the time a request reaches this seam the reading
       * has already happened, in `src/uploads/resolve.ts`, under the upload
       * root's containment guard — so **a driver never receives a filesystem
       * path from a caller and never opens a file**. A variant carrying a
       * path would have put a second path resolver behind that guard, with
       * its own rules about what a relative name means, checked by nobody;
       * Playwright resolves one against `process.cwd()`.
       *
       * That the driver cannot read a file is the property worth keeping. It
       * is visible here, in the type, rather than left as a convention the
       * next implementation of this seam might not know about.
       */
      readonly action: 'upload';
      /** The file input, or a visible label whose control is one. */
      readonly ref: string;
      /** What to attach: a name, a type, and the bytes themselves. */
      readonly files: readonly UploadFile[];
    };

/**
 * What a request looks like **before** the files have been read: every other
 * verb exactly as it will reach the driver, and `upload` carrying the names
 * the caller sent rather than the bytes.
 *
 * ── Why the two shapes are separate types ───────────────────────────────
 *
 * `upload` is the one verb whose validated form and whose driver form are not
 * the same thing, because a step happens between them: the resolver reads the
 * named files under the upload root, which is where containment is enforced
 * and where a name becomes bytes. One type spanning both would have to make
 * that field either loose enough to hold a name or loose enough to hold a
 * buffer — and either way the compiler would stop being able to say which
 * stage a given value is at, which is exactly the fact worth keeping.
 *
 * So `validateAction` returns this, `readUploadFiles` turns it into an
 * {@link ActionRequest}, and **a driver can only be handed the second**. That
 * a driver cannot be passed an unresolved name is a property the type system
 * holds rather than a convention someone has to remember.
 */
export type ValidatedAction =
  | Exclude<ActionRequest, { action: 'upload' }>
  | {
      readonly action: 'upload';
      readonly ref: string;
      /** The caller's names, relative to the upload root. Not yet resolved. */
      readonly paths: readonly string[];
    };

/** The kinds of artefact a read can ask for (`SCHEMA.md` §3.9). */
export type ReadArtifact = 'snapshot' | 'console' | 'network' | 'cookies';

/**
 * Every artefact a read can ask for, for a caller that has to enumerate them.
 *
 * Snapshot first because it is the default and the only load-bearing one
 * (`SCHEMA.md` §3.9): every element reference `browser_act` takes comes from
 * it, so a read that omitted it would be useless in the ordinary case.
 */
export const READ_ARTIFACTS: readonly ReadArtifact[] = [
  'snapshot',
  'console',
  'network',
  'cookies',
];

/**
 * How an artefact comes to be, which decides what asking for it costs.
 *
 * **This is the fact `SCHEMA.md` §3.9 asks to be understood rather than
 * merely obeyed**, so it is on the seam as data instead of in a comment
 * somebody has to find:
 *
 * - **`accumulated`** — the browsing context has been recording it since the
 *   moment it existed, whether or not anybody intends to ask. Console output
 *   and network activity, and **only** those two. There is no request that
 *   starts or stops the collection, so the default's filter is on *what gets
 *   written to disk*, not on what gets collected, and **the cost of not
 *   asking is zero**: a caller that realises afterwards that it wanted the
 *   console asks on its next read and gets the accumulated history, not a
 *   recording that started when it asked. That is what makes a narrow default
 *   cheap rather than a trap, and it is why there is **no console-listener
 *   action** on `browser_act` and no hole where one would go — *arm, act,
 *   collect* is served by *act, then read*.
 * - **`live`** — answered at the moment of asking, against the context, with
 *   no accumulated log behind it. **Cookies, and cookies alone.** Asking is a
 *   real operation with a real cost — small, but not zero — and the answer is
 *   a snapshot of that instant rather than a history. So this one is off by
 *   default for a second reason on top of the obvious one.
 * - **`generated`** — produced on request from the page as it is now. The
 *   snapshot.
 */
export type ArtifactCollection = 'accumulated' | 'live' | 'generated';

/**
 * What a caller is looking for in the snapshot, already read into a matcher.
 *
 * **Resolved by the service, not here.** A caller spells this `/…/` or as
 * plain text (`resolveSnapshotFilter`, `src/service/pages.ts`), and the
 * refusal for a pattern that does not compile belongs on that side with every
 * other refusal. What crosses this seam is the decided thing: a driver either
 * matches a string case-insensitively or tests a compiled expression, and has
 * no spelling left to interpret.
 */
export type SnapshotFilter =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'pattern'; readonly pattern: RegExp };

/**
 * What a read may be narrowed by, beyond which artefacts it wants.
 *
 * ── Why this is an options object and not a second positional argument ──
 *
 * `read` has exactly one narrowing, which a second positional parameter would
 * carry perfectly well. The object is chosen anyway, because a second
 * narrowing — a `find` over the console log is the obvious candidate, and it
 * is a different argument matching different lines — would arrive as a third
 * positional, and a call site reading `read(tab, artifacts, filter,
 * undefined)` is where a value silently goes to the wrong slot.
 *
 * **Optional in full**, so every existing call site that wants the whole
 * snapshot keeps its two-argument shape and nothing had to be touched to stay
 * still.
 */
export interface ReadOptions {
  /**
   * Narrow the **snapshot** to matching lines and their ancestors.
   *
   * Names the artefact it applies to deliberately: a caller asking for the
   * console and the snapshot in one read gets a filtered snapshot and a whole
   * console, and a field called `find` would have promised otherwise. The
   * console is accumulated text a caller can search itself; the snapshot is
   * the one whose size is the reason to filter (§3.9).
   */
  readonly snapshotFind?: SnapshotFilter;
  /**
   * Present when this tab has received a secret in this lease (§3.8a): every
   * artefact written is scrubbed of the secret's values, and the snapshot of
   * every password field's value.
   */
  readonly secrets?: SecretScope;
}

/**
 * Which artefacts are which. Written down so *"is this already being
 * collected"* has a stable answer per artefact rather than being something to
 * reason out each time somebody reads the default.
 */
export const ARTIFACT_COLLECTION: Readonly<Record<ReadArtifact, ArtifactCollection>> = {
  snapshot: 'generated',
  console: 'accumulated',
  network: 'accumulated',
  cookies: 'live',
};

/**
 * One cookie, as a summary — **and there is no field here for its value.**
 *
 * `SCHEMA.md` §3.9 and §7.1 `read.cookies_no_values`: a cookie read returns
 * names, domains, paths, expiries and flags. **Not truncated, not masked: the
 * field is absent.** A service handing over cookie values is a
 * credential-export feature whatever else it is called, and §3.13 refuses the
 * write side for the same reason.
 *
 * **The absence is expressed as a type rather than as a redaction step**, and
 * that is the point of putting it on the seam. A shape with a `value` field
 * that something later blanks has a moment in which the value is in this
 * process's memory and one forgotten path away from a file; a shape with no
 * such field has nowhere to put one. Row #23 owes the test that seeds a
 * cookie with a known string and asserts the string appears nowhere in the
 * response **or in the file** — because a type stops this process holding a
 * value, and cannot stop a driver writing one into a file it names.
 */
export interface CookieSummary {
  readonly name: string;
  readonly domain: string;
  readonly path: string;
  /** When it expires, or null for a session cookie. */
  readonly expires: string | null;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite: 'Strict' | 'Lax' | 'None' | null;
}

/**
 * A read's result, per artefact.
 *
 * **The contents are never here** (`SCHEMA.md` §3.9): a read returns a path,
 * a size and whether it was truncated, because a full snapshot or network log
 * entering a conversation is paid for once in money and on every later turn
 * in context. The driver writes the file and reports where; the service
 * decides where the file may go (#45).
 */
export interface ArtifactResult {
  readonly artifact: ReadArtifact;
  readonly path: string;
  readonly bytes: number;
  readonly truncated: boolean;
}

/**
 * A rectangle to paint over before a picture is taken (`SCHEMA.md` §3.11's
 * `mask`).
 *
 * **Masking before the pixels exist beats filtering afterwards**, because a
 * region that was never captured cannot be reported as changed. That is why
 * this is on the seam rather than something the pipeline does to the image it
 * got back: a mask applied after the shutter is a mask that was, for one
 * moment, not applied.
 */
export interface CaptureMask {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * What a driver is asked for when a picture is wanted.
 *
 * **No tier and no resolution.** The driver takes the picture the page can
 * give; deciding which rung it is shrunk to, and doing the shrinking, is the
 * pipeline's (#31) — see {@link RawCapture} for why that split is where it is.
 */
export interface CaptureRequest {
  /** `viewport` unless the caller asked otherwise; `element` names a selector. */
  readonly fullPage: boolean;
  readonly selector?: string;
  /** Areas painted over **before** the shutter, never after. */
  readonly mask?: readonly CaptureMask[];
  /**
   * Present when this tab has received a secret in this lease (§3.8a): every
   * password field, and any element whose text contains a secret's value, is
   * masked, and the reported address is scrubbed.
   */
  readonly secrets?: SecretScope;
}

/**
 * A picture, as the browser produced it, **in memory**.
 *
 * ── Why the driver returns bytes and not a path ─────────────────────────
 *
 * Every other artefact on this seam comes back as a path
 * ({@link ArtifactResult}) because a snapshot or a network log entering a
 * conversation is paid for on every later turn. A capture is different in one
 * specific way and identical in every other: the image still never reaches a
 * caller — §3.11 is explicit that what comes back is *"a path, the dimensions
 * … **never the image**"* — but between the shutter and the file there is a
 * **downscale**, and the thing that downscales is the pipeline rather than the
 * browser.
 *
 * So the choice is between a driver that writes a file the pipeline
 * immediately rewrites, and a driver that hands over bytes the pipeline writes
 * once. The second is chosen, and the deciding argument is not the extra
 * write: it is **`SCHEMA.md` §1.7a's "the service decides where the file may
 * go"**. A driver that picked a path would be a second thing choosing
 * locations under the artifact root, and rule two of `artifacts/store.ts` —
 * nothing lands outside the tree — would then hold in one place and be a
 * convention in another.
 *
 * The cost is stated rather than hidden: **a full-page capture of a long page
 * is held in memory in full.** That is bounded by what a browser was willing
 * to produce in one image, and it is the same bound a downscaler would face on
 * reading the file back.
 */
export interface RawCapture {
  /** The encoded image. PNG, which is what every driver here produces. */
  readonly image: Uint8Array;
  /** What the browser produced, before any shrinking (`captures.source_*`). */
  readonly width: number;
  readonly height: number;
  /**
   * The viewport width the picture was taken at — **the breakpoint**
   * (`captures.viewport_width`, §1.7). Read from the page rather than from
   * whatever the caller last asked to resize to, because those disagree
   * whenever a resize did not take.
   */
  readonly viewportWidth: number;
  /** Where the tab actually is, for `captures.url` (§1.7). */
  readonly url: string;
}

/** What evaluating an expression produced (`SCHEMA.md` §3.10). */
export interface EvaluationResult {
  /**
   * The value, when it was small enough to return inline. The inline cap and
   * the spill-to-path decision are row #24's; both outcomes are expressible
   * here so that row does not have to widen the seam to ship.
   */
  readonly value?: unknown;
  /** Where it was written instead, when it was not. */
  readonly path?: string;
  readonly bytes: number;
}

/**
 * A file the service has asked the page to fetch (`SCHEMA.md` §3.18).
 *
 * **The url is absolute, and making it absolute is not the driver's job.**
 * A relative href is resolved against the tab's last url in the service
 * layer, because the host it resolves to is gate input: deciding it after
 * the driver had already chased the redirect would ask the fence about a
 * site it never saw. The scheme fence lives at that same point — the
 * refusal is pinned as a *driver-never-asked* rejection in the operations
 * tests, not as validation each driver redoes — so the only addresses that
 * reach an implementation here are ones the fence let through. (The seam
 * conformance suite hands one implementation a `data:` address on purpose,
 * to ask about result arithmetic without a server; that question belongs to
 * the seam, and it says so at the call.)
 *
 * **`maxBytes` travels with the request rather than being configured on
 * the session**, so the cap the service enforces before writing and the
 * cap the in-page fetch enforces while reading the body are the same
 * number by construction, not two settings that can drift apart.
 */
export interface DownloadRequest {
  /** An absolute `http(s)` address, already fenced by the service. */
  readonly url: string;
  /** Refuse above this many bytes, before the bytes are kept. */
  readonly maxBytes: number;
  /**
   * How long the fetch may take, in milliseconds, when the caller wants a
   * bound other than the driver's own. A server that never answers, or
   * drips bytes under the ceiling, would otherwise hold the call — and the
   * lease's after-commit work — open indefinitely; the ceiling bounds the
   * bytes, and this bounds the clock.
   */
  readonly timeoutMs?: number;
}

/**
 * What fetching a file produced (`SCHEMA.md` §3.18).
 *
 * **Base64, not bytes, and that is a seam constraint rather than a
 * preference.** The fetch runs inside the page, and a page hands
 * `page.evaluate` only what survives a JSON round-trip — raw bytes do not.
 * Base64 costs about a third, which is why the size cap is enforced twice:
 * in the fixed in-page expression while the body streams in, and again in
 * the service before anything is written.
 *
 * **`bytes` is the decoded count, computed by the driver**, not the length
 * of the base64 text — the service re-checks it against `maxBytes` and
 * must be comparing the same quantity the cap was set in.
 */
export interface DownloadResult {
  /** The file's contents, base64-encoded. */
  readonly base64: string;
  /** What the server said the file is, when it said. */
  readonly mime?: string;
  /**
   * Where the fetch ended, after any redirects. **Not decoration**: on an
   * attached lease the site fence is asked of this host before a single byte
   * is written, because the address that was allowed is not always the host
   * the bytes arrived on (`DECISIONS.md` §13p). A driver that echoed the
   * request URL back instead of reporting the response's would quietly take
   * the fence down.
   */
  readonly finalUrl: string;
  /** Decoded byte count. */
  readonly bytes: number;
}

/**
 * The tab-scoped operations. **Every one of them is singular in its tab.**
 *
 * Split out from {@link BrowserSession} rather than inlined so that the
 * property is legible as a property: this is the whole set of things that can
 * be done to a page, and the absence of anything plural or browser-wide is
 * visible in one place rather than inferred from a longer list.
 *
 * Every member is declared and none is implemented here. Row #21 brings
 * {@link TabOperations.closeTab}, #22 brings {@link TabOperations.navigate}
 * and {@link TabOperations.act}, #23 brings {@link TabOperations.read} and
 * #24 brings {@link TabOperations.evaluate}. A fake that answers all of them
 * is what lets the rows before those write rejection tests that assert
 * nothing happened.
 */
/**
 * One validated storage entry the service hands to the driver (§3.2, #65).
 *
 * **Declared on the seam rather than in the service layer**, in the same
 * direction as every other type here: `pages.ts` and its neighbours import
 * this file, and nothing in this directory imports theirs. A seam that
 * reached back into the service for the shape of its own parameter would make
 * the driver depend on the thing it exists to be independent of — and the
 * fake, which is a driver, would then be unable to satisfy the interface
 * without dragging the service in with it.
 *
 * The validation that produces one of these lives in `storage-seed.ts`, which
 * is the right place for it: the refusals are service rules, and this is only
 * the shape they produce.
 *
 * **A string value, and that is the load-bearing field.** See
 * {@link TabOperations.seedStorage} for what the string buys.
 */
export interface StorageSeedEntry {
  /** The origin it is written into, as a scheme and host. */
  readonly origin: string;
  /** `local` or `session`. Both per-origin key-value stores. */
  readonly area: 'local' | 'session';
  readonly key: string;
  /** **A string, never a structure and never an expression.** Stored verbatim. */
  readonly value: string;
}

/** The storage areas on offer. Cookies are refused by not being here (§3.2). */
export type StorageSeedArea = StorageSeedEntry['area'];

/**
 * What became of a tab a caller asked to close.
 *
 * ── Why the answer is a returned value and emphatically not a thrown one ─
 *
 * `SCHEMA.md` §2.4b makes closing best effort: a tab that will not close is a
 * leaked tab and not a leaked lease, and {@link TabOperations.closeTab} says
 * below that a rejection here is information for the row rather than a failure
 * to propagate. That settles how a *failure* travels — it does not settle how
 * **"there was nothing here to close"** travels, and those are different
 * facts. An absent page is neither an error to raise nor a success to report.
 *
 * A seam that answers nothing cannot carry that distinction at all, and the
 * consequence falls on the store rather than on the caller: the row gets
 * written `state='closed', close_failed=0` whether or not a page was ended.
 * **That particular row is self-masking**, which is what makes the distinction
 * worth a type. `doctor` counts rows stranded at `closing` and `status`
 * selects `close_failed = 1`, so a row that goes straight to `closed` is
 * invisible to both instruments built to find leaked pages — a page can sit
 * open on a person's screen while every query says the store is healthy.
 *
 * So the distinction is carried *in the value*, where a caller has to receive
 * it in order to record anything, rather than in an exception a best-effort
 * caller is specified to swallow.
 *
 * - `closed` — a page was found and it is gone. **The only outcome on which a
 *   row may be recorded closed.**
 * - `not_found` — no page in this browser answers to that name: the tab was
 *   already gone, the name belongs to another browser, or the implementation
 *   cannot address it. **Neither an error nor a success** — it is the absence
 *   of evidence either way, so the row must not claim the page was closed.
 * - `refused` — closing this particular tab is not permitted, which means the
 *   keeper and only the keeper (§3.15, §7.3). Kept distinct from `not_found`
 *   so that a page protected *on purpose* never reads as a handle that merely
 *   failed to resolve: one is a rule doing its job and the other is a gap, and
 *   a seam that spells them the same way invites the reader to treat a
 *   deliberate safety rule as an implementation accident.
 */
/**
 * What a secret's use recorded, for the ledger (§3.8a). **Never the value.**
 *
 * `deny` carries the rule that refused; `origin` and `field` are present
 * whenever they had been established when the decision was made.
 */
export interface SecretUse {
  readonly name: string;
  readonly origin: string | undefined;
  readonly field: SecretFieldKind | undefined;
  readonly outcome: 'allow' | 'deny';
  readonly rule?: string;
}

/**
 * How a driver reaches secrets for one operation on one tab (§3.8a).
 *
 * ── Why the values are re-resolved rather than remembered ───────────────
 *
 * The service is spawned per caller and exits with it, so a command-line
 * `read` after a command-line `fill` is a different process from the one that
 * typed the secret. The store records **which names** a tab received — never
 * a value — and an operation that has to scrub resolves those names again.
 * A value is therefore held only for the length of the operation that needed
 * it, in the process performing it.
 *
 * Supplied by the service only when it matters: for an `act` carrying a
 * sentinel, and for every operation on a tab that has already received one.
 * A driver given no scope behaves exactly as it does without this feature.
 */
export interface SecretScope {
  /** Resolve one name. Rejects with a refusal that names the secret and never the value. */
  readonly resolve: (name: string) => Promise<ResolvedSecret>;
  /** Names this tab received earlier in this lease. Their values are scrubbed from everything. */
  readonly received: readonly string[];
  /** Told the outcome of every attempt to type a secret, for the ledger. */
  readonly record: (use: SecretUse) => void;
}

export type TabCloseOutcome = 'closed' | 'not_found' | 'refused';

export interface TabOperations {
  /**
   * Close this tab. **The only destructive operation on this seam, and it is
   * scoped to one tab** — which is the shape `DECISIONS.md` §5 asks for: a
   * destructive operation keeps its own name and is never folded under an
   * action parameter, because a rule matching on the operation's name goes
   * invisible the moment it becomes a string argument.
   *
   * Closing is **best effort by design** (`SCHEMA.md` §2.4b): it runs after
   * the arbitration transaction has committed, so a tab that will not close is
   * a leaked tab and not a leaked lease. The capacity is already back. A
   * rejection here is therefore information for the row rather than a failure
   * to propagate to the caller.
   *
   * **It answers with what it did** ({@link TabCloseOutcome}), because
   * best-effort and silent are not the same thing. The caller is entitled to
   * tolerate a failure; it is not entitled to record a success it has no
   * evidence for, and before this returned a value it had no way to tell the
   * two apart. An implementation must resolve the tab the way every other verb
   * on this seam resolves one — including across process boundaries, since
   * this service is spawned per caller and the process releasing a lease is
   * routinely not the one that opened its tab.
   */
  readonly closeTab: (tab: TabHandle) => Promise<TabCloseOutcome>;

  /**
   * Point a tab at an address, and report where it actually ended up.
   *
   * `waitMs` is how long the navigation may take before it is abandoned. It
   * is optional because the sensible default belongs to the browser library
   * rather than to this service: a caller that has no opinion about how slow
   * a page is should not have to invent a number, and a number invented here
   * would be one this seam had no basis for.
   *
   * **It is a bound on the navigation, not a pause after it.** An
   * implementation waits *up to* this long for the page and returns as soon
   * as the page is there, so a larger value costs nothing on a page that
   * loads quickly. That distinction is worth keeping in front of whoever
   * reads a transcript: two calls differing only in this argument are not an
   * experiment in how long a page was given to settle, because neither call
   * waited any longer than the page took.
   */
  readonly navigate: (
    tab: TabHandle,
    url: string,
    waitMs?: number,
    secrets?: SecretScope,
  ) => Promise<NavigationResult>;

  /**
   * Write storage entries into their origins **before this tab's first
   * navigation** (`SCHEMA.md` §3.2, row #65).
   *
   * ── Why this is a member of the seam rather than a page expression ──────
   *
   * It is the entire safety argument for `storage_seed`, and it is
   * **structural rather than a promise**. The declared parameter is a list of
   * {@link StorageSeedEntry} — an origin, an area, a key and a **string** —
   * so an implementation of this member receives a key and a string and has
   * nowhere to put an expression. **There is no position in this signature in
   * which a caller's bytes could be read as a program.**
   *
   * Contrast {@link TabOperations.evaluate}, which takes a `string` that *is*
   * a program by declaration. The difference between the two is the whole of
   * why the argument that was measured being abused (§9.4 — enumerating other
   * callers' tabs, reading local credential files, making authenticated
   * outbound requests) is not the argument being offered here.
   *
   * **What this does not claim**, stated because the seam's honesty
   * convention requires the limit to be named beside the guarantee: it
   * prevents this argument from becoming a code channel. It does **not** make
   * a seeded value harmless. A token written into an origin's storage is a
   * credential in a browser, and on the signed-in browser that browser is
   * shared with every other caller (§1.2). What bounds *that* is the refusal
   * list in `storage-seed.ts` and the ledger row, not this interface.
   *
   * **Ordering is the caller's, and it is not enforceable here.** "Before the
   * first navigation" is a property of the sequence the service performs, so
   * a driver cannot check it — this member could be called at any time and
   * would do the same thing. It is asserted where sequences are observable,
   * against the fake's call log, rather than implied to be a guarantee of
   * this signature.
   */
  readonly seedStorage: (tab: TabHandle, entries: readonly StorageSeedEntry[]) => Promise<void>;

  /**
   * Perform one page verb. Row #22 returns a **fresh snapshot after every
   * change**, because the caller's next element reference has to come from
   * the page as it is now (`SCHEMA.md` §3.8).
   */
  readonly act: (
    tab: TabHandle,
    request: ActionRequest,
    secrets?: SecretScope,
  ) => Promise<ArtifactResult>;

  /**
   * Write the requested artefacts to disk and report where each went.
   *
   * {@link ReadOptions} narrows what is **written**, never what is returned:
   * the result is a path per artefact whether or not anything was filtered,
   * which is what keeps a filtered read from being a second return shape a
   * caller has to branch on (`DECISIONS.md` §3, references not payloads).
   */
  readonly read: (
    tab: TabHandle,
    artifacts: readonly ReadArtifact[],
    options?: ReadOptions,
  ) => Promise<readonly ArtifactResult[]>;

  /**
   * The cookie summary as data — **names, domains, paths, expiries and flags,
   * and structurally no values** ({@link CookieSummary}).
   *
   * Separate from {@link TabOperations.read} rather than folded into it, and
   * the reason is the rule rather than convenience. §7.1
   * `read.cookies_no_values` is a **shape**, not a refusal: the way to make a
   * shape true is for the value to have nowhere to live. A driver that
   * serialised cookies to a file itself would put the only place the
   * redaction could be checked inside the module that has the values, where
   * this repository's own test could observe the file and never the step. By
   * handing back {@link CookieSummary} — a type with no value field — the
   * redaction happens at the seam, and what row #23 writes to disk is
   * something that never had a value in it.
   *
   * **A live query** ({@link ARTIFACT_COLLECTION}), so calling this costs
   * something and the answer describes that instant rather than a history.
   */
  readonly cookies: (tab: TabHandle) => Promise<readonly CookieSummary[]>;

  /** Evaluate an expression in the page (`SCHEMA.md` §3.10). */
  readonly evaluate: (tab: TabHandle, expression: string) => Promise<EvaluationResult>;

  /**
   * Stop the page moving: animations and transitions stopped, the text caret
   * hidden, web fonts waited for (`SCHEMA.md` §3.11).
   *
   * **Separate from {@link TabOperations.capture} rather than folded into
   * it**, and the separation is the whole reason it is testable. §3.11 calls
   * settling *"the highest-value line in the whole comparison feature"*,
   * because without it **the same page produces different pixels run to run** —
   * a fading banner, a transition mid-flight, a blinking caret, a spinner, an
   * image that arrived one frame later. No threshold fixes any of that: a
   * colour tolerance is a per-pixel comparison and has nothing to say about
   * something that moved.
   *
   * A driver that settled inside its own capture would make *"every capture
   * settles first"* an implementation detail of whichever driver is installed,
   * provable only by inspecting it. As two calls, the ordering is the
   * pipeline's, it is one assertion on the fake's call log, and a driver that
   * forgot to settle cannot hide the omission.
   */
  readonly settlePage: (tab: TabHandle) => Promise<void>;

  /**
   * Take a picture and hand back the pixels.
   *
   * **The correct-surface setting is not a parameter here, and that is
   * deliberate.** `capture.surface_required` (§7.3) says no capture is ever
   * taken with it disabled — in a windowed browser it returns another tab's
   * pixels, with no error, *a wrong answer that looks exactly like a right
   * one*. A parameter would be a way to disable it, so there is none: it is a
   * property of an implementation of this seam, owed by row #20, and a build
   * rule rather than a run-time check because the correct behaviour is that the
   * call never happens.
   */
  readonly capture: (tab: TabHandle, request: CaptureRequest) => Promise<RawCapture>;

  /**
   * Fetch a file the page links, with the page's own credentials, and hand
   * the bytes back across the seam (`SCHEMA.md` §3.18).
   *
   * **A fetch in the page, not a browser download.** The browser's own
   * download machinery writes where the *browser* chooses, outside the
   * artifact tree, invisible to the store and uncountable by it — see
   * `DECISIONS.md` §13p for why the fetch route won and what it gives up.
   * The fetch runs as a fixed, service-owned expression (the same standing
   * that lets the attached driver run its own scroll and measurement code
   * while caller `evaluate` stays refused), so the caller never supplies
   * code and the url is the only variable.
   *
   * **The cap is requested, not assumed.** {@link DownloadRequest.maxBytes}
   * must be honoured *while the body is read*, not after: holding a
   * two-gigabyte response in memory to discover it was over the cap is a
   * machine-wide outage with extra steps, which is the same reason the
   * upload caps live where they do.
   */
  readonly download: (tab: TabHandle, request: DownloadRequest) => Promise<DownloadResult>;
}

/**
 * An attached browser: what a caller holds once it has reached one.
 *
 * **There is nothing on this interface that ends a browser.** No close, no
 * kill, no restart, no reap, no close-every-tab — see this file's header for
 * what that does and does not amount to. Reap and restart are administrative
 * operations on the administrative surface (`SCHEMA.md` §4.3), and what fails
 * the build is either of them appearing on the agent surface (§7.3).
 *
 * `detach` is the exception that proves the rule, and it is worth being
 * explicit about why it is not destructive: **attaching and detaching were
 * measured to be non-destructive** to tabs, cookies and local storage — a
 * caller connecting and disconnecting leaves the browser exactly as it found
 * it (§1.2a). That measurement is the property the whole shared-session
 * design rests on. Detaching ends *this process's connection* and nothing
 * else; the browser outlives it, which is the entire model.
 */
export interface BrowserSession extends TabOperations {
  readonly describe: () => BrowserDescription;

  /**
   * Open a tab and return its handle. One call, one tab — there is no count
   * argument, because a lease is one tab (`SCHEMA.md` §2.3) and a caller that
   * wants three claims three times.
   */
  readonly openTab: () => Promise<TabHandle>;

  /**
   * Every page open in this browser at the moment it is asked, including ones
   * no lease of this service's owns.
   *
   * Row #21's reconciliation is against the browser rather than against a
   * restart: a live browser is **asked what is actually open**, a page no live
   * lease owns is closed, and a tab a live lease believes it owns that is not
   * there is marked closed. Neither half of that is expressible without being
   * able to ask, so the ability to ask is on the seam from the start.
   */
  readonly listTabs: () => Promise<readonly TabHandle[]>;

  /**
   * Ensure the keeper tab exists, and report its handle.
   *
   * **One blank, never-leased, never-addressable tab per browser, never
   * counted against the budget** (`SCHEMA.md` §3.15). It is a correctness
   * mechanism rather than tidiness: the signed-in browser is headed, and a
   * headed browser **dies within about half a second of its final tab
   * closing** — so without it, the last caller to release its lease destroys
   * the shared authenticated session by doing the single most ordinary thing
   * a caller ever does.
   *
   * It is a separate call from {@link BrowserSession.openTab} for two
   * reasons: the keeper tab is not capacity and must never be handed to a
   * lease, and it is a **spawn-time precondition in its own right** (§7.2),
   * so something has to be able to establish and report it independently of
   * anyone claiming anything. Row #56 implements it and owns the headed test
   * that proves it.
   *
   * The handle it returns is deliberately not addressable by any caller: it
   * exists so the service can assert the tab is present and exclude it from
   * the count, not so anything can drive it. **A caller cannot close what it
   * cannot name** (§3.13).
   */
  readonly ensureKeeperTab: () => Promise<TabHandle>;

  /**
   * Whether **this process's connection** is still usable, asked of the
   * connection itself rather than of the machine.
   *
   * ── Why this is a different question from "is the browser running" ──────
   *
   * `BrowserSessions.liveness` already answers the machine's question: it
   * reads the discovery record and asks the endpoint who it is, which
   * establishes that *a browser process exists and is the one on record*. A
   * connection is a second thing that can end independently of that — the
   * browser can restart, a target can close, a protocol socket can drop —
   * and when it does, the browser answers `live` while every page verb
   * performed over the dead connection fails with `Target page, context or
   * browser has been closed`.
   *
   * Those are two halves of one state, and conflating them is what lets a
   * dead connection be handed out for the life of a long-running process. So
   * this asks the only party that knows: the connection.
   *
   * ── Required, because optional made the fix inert ───────────────────────
   *
   * This member was **first written optional**, on the reasoning that a
   * session which cannot answer has observed nothing and that an unavailable
   * observation should never conclude the negative — the rule `liveness`
   * follows when it returns `unknown` rather than `gone`. That reasoning is
   * sound about *observations*. It was the wrong shape for a *seam member*,
   * and the difference is worth stating because it cost a whole review round.
   *
   * An optional member cannot distinguish "this source was asked and could
   * not say" from "nobody implemented this". Those got the same answer —
   * assume usable — and the second one was the production state: the sole
   * production session simply did not implement it, `tsc --noEmit` accepted
   * that because the member was optional, and every real call took the
   * assume-usable branch. The guard shipped, passed review, and changed no
   * caller's behaviour at all.
   *
   * So the default that made the member safe to roll out is the same property
   * that let its only production implementation be omitted silently. Required
   * is the stronger form here and costs nothing: `BrowserSession` is internal
   * — the package publishes `bin` entries only, with no `main` and no
   * `exports` — so there is no out-of-tree session source for the permissive
   * default to protect. A source that genuinely cannot answer should say so
   * by returning `true` **explicitly and with a comment**, which is a
   * decision a reader can see, rather than by staying silent.
   *
   * **It must not perform input/output or throw.** It is consulted on the hot
   * path before every page verb, so it reads a flag the connection already
   * maintains; a check that talked to the browser would put a round trip in
   * front of every call and could itself fail in the state it exists to
   * detect.
   */
  readonly isConnected: () => boolean;

  /**
   * The address a tab is on right now, as this connection already knows it —
   * or `undefined` when it holds no live page under that name.
   *
   * Held to {@link BrowserSession.isConnected}'s terms: **no input/output, no
   * waiting, no throwing, and nothing that touches the page.** A connection is
   * told of each navigation as it commits, so the answer is there to be read;
   * mid-navigation it is the address last committed. A tab this session has
   * not driven is not looked for, because looking is a round trip.
   *
   * Required, for the reason given above: a source that cannot say answers
   * `undefined` where a reader can see it.
   */
  readonly addressOf: (tab: TabHandle) => string | undefined;

  /**
   * End this process's connection. Non-destructive, and the browser is
   * unaffected — see this interface's own note above.
   */
  readonly detach: () => Promise<void>;
}

/** What a cold start needs to be told, since none of it may be defaulted. */
export interface ColdStartRequest {
  readonly browser: BrowserId;
  /**
   * **Mandatory, and never a default profile location** (`SCHEMA.md` §7.2,
   * `launch.explicit_profile_dir`). Two independent justifications, and each
   * would be sufficient on its own: a default location is shared with
   * anything else that also takes the default, so an unrelated run that
   * started first would stop this service starting at all; and with browsers
   * adopted rather than owned, **profile identity is a path** — without a
   * stable one there is nothing to attach to later.
   *
   * Required rather than optional so that omitting it is a type error and not
   * a silent fallback. The refusal for an empty or unusable one is row #20's,
   * because a value can be present and still be wrong.
   */
  readonly profileDirectory: string;
  readonly mode: BrowserMode;
}

/**
 * Reaching a browser. Two paths, because there are two acts.
 *
 * **Browsers are adopted, not owned** (`SCHEMA.md` §1.2a). No process here
 * lives long enough to be a browser's parent — the service is spawned by a
 * caller and exits with it — so a browser that belonged to a process would die
 * with the first caller that finished, taking every other caller's tabs with
 * it. Hence: whichever caller finds none running starts one, everyone after
 * attaches, and the browser outlives every process that touched it.
 *
 * **Attaching is the ordinary case and launching is the rare one**, which is
 * the opposite of how the two names read. They are separate members rather
 * than one `connect` with a fallback because the fallback is precisely the
 * thing that must not be automatic: two callers arriving at an empty machine
 * at the same instant must produce **one launch, not two**, and that is
 * arbitrated in the store by row #54 rather than by whoever asked first.
 */
export interface BrowserDriver {
  /**
   * Attach to a browser that is already running, having checked the record
   * first.
   *
   * The record is a claim and not a proof (§1.2c), so an implementation owes
   * **both** checks before it connects — the endpoint answers, and the browser
   * identifies itself as the expected one. Row #53 is where those checks are
   * built. Refuses rather than connecting to something it cannot identify:
   * attaching to a stranger is worse than failing to attach, because it
   * succeeds.
   */
  readonly attach: (browser: BrowserId, record: DiscoveryRecord) => Promise<BrowserSession>;

  /**
   * Start a browser that is not running, **detached**, and attach to it.
   *
   * Detached is a measured requirement rather than a preference (§1.2a):
   * launching through an automation library's own launcher **kills the
   * browser when that client closes** — correct for a test and fatal for a
   * shared browser — whereas spawning the binary detached survived its
   * spawning process being killed uncleanly, staying healthy and
   * re-attachable for around 90 minutes with its pages intact.
   *
   * **Success is an endpoint that answers, asserted positively, never
   * inferred from the launch not failing.** A second browser started against a
   * profile directory already in use does not report a lock error: it hands
   * its address to the browser already holding the profile, with nothing on
   * the error stream and **no debugging endpoint of its own ever opened**.
   * (It does not exit on its own either — see `launch.ts`, whose
   * kill-condition table ends that losing process.) Row #20
   * owes that assertion and row #55 owes the bound on how long to wait for it,
   * which `SCHEMA.md` §1.2b records as genuinely open rather than settled.
   */
  readonly coldStart: (request: ColdStartRequest) => Promise<BrowserSession>;
}
