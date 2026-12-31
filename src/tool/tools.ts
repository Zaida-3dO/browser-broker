import { OPERATION_NAMES, type OperationName } from '../adapter/operations.ts';
import { BROWSER_CHOICE_GUIDANCE, PAGE_ACTIONS } from '../browser/driver.ts';

/**
 * The thirteen tools, their descriptions, and their argument schemas.
 *
 * ── Surface area is a standing tax, and this file is where it is paid ────
 *
 * `SCHEMA.md` §3.1 opens with it: every description here sits in a connected
 * session's context **on every turn**, whether or not anything calls the
 * tool. Thirteen descriptions is the whole agent-facing documentation of this
 * service and it is also a per-turn cost on every session, so each one is
 * written to be the shortest text that still prevents a wrong call.
 *
 * **`browser_doctor` had to argue for its own cost, and the argument is the
 * condition it answers.** `browser_doctor` is the diagnosis half of a remedy
 * whose other half is a shell command. §3.13's evidence: ten tabs stranded by
 * a crashed session make *every claim succeed and every navigate fail*, and
 * the thing that names that fault is the preconditions report. A caller
 * driving this surface over a pipe may have no shell at all, so the caller
 * most likely to be stuck is the one that cannot reach the remedy — or even
 * the diagnosis. Being able to read *why* is what turns "the browser is
 * broken" into a sentence a person can act on.
 *
 * **`browser_profile_sessions` pays the same tax and owes the same
 * argument** (§3.19 carries it in full). It is the second tool here that
 * reads and does not write, and the second that needs no lease — and it is
 * admissible for the same kind of reason: **the question has to be asked
 * before the caller holds anything.** *Is this profile signed in to this
 * site?* has to be answered **before** navigating, because navigating a
 * stale profile is what wipes the leftovers; by the time a lease exists the
 * caller is one call from the thing it was avoiding, and the read that
 * answers the question from the live browser needs exactly that lease. So
 * the check reads the profile's cookie store off disk — names, hosts,
 * expiries, flags, **never values** — starts no browser and takes no lock.
 *
 * **The description is the only place a calling agent reliably reads.** Not
 * `SCHEMA.md`, not a wiki, not a refusal it has not hit yet. So where a fact
 * changes what a caller does — that `browser_status` is also the renew verb,
 * that the browser choice has no default, that `browser_doctor` needs no lease — the
 * fact is in the description rather than only in the argument list.
 *
 * **`browser_sign_in`'s description is the strongest case of that rule, and
 * the reason it reads as an instruction rather than a summary.** The failure
 * it exists to end is a caller hitting a login wall and never learning it
 * could ask — and **no refusal can reach that caller**, because it never
 * makes a call to be refused. It abandons the task or fabricates a session
 * instead, which is what 25 measured sessions did in a month. There is no
 * second surface for that guidance to live on, so the description names the
 * alternative outright, the way a refusal would.
 *
 * ── What is deliberately absent ─────────────────────────────────────────
 *
 * **There is no browser-scoped destructive verb, and there must never be
 * one.** No close-browser, no kill-all, no restart. `SCHEMA.md` §3.13 makes
 * that part of the contract rather than an omission: the administrative
 * operations act on something every caller shares, so they are commands a
 * person runs (§4.3, §5.4) and the ledger records that a person did.
 * **The worst thing an agent can do through this surface is close its own
 * tab**, and that ceiling is the reason this surface can be handed to an
 * arbitrary caller at all.
 *
 * **`browser_sign_in` (both actions) moves a browser's state and
 * does not breach that ceiling**, which is worth stating because they look like
 * the exception. Both actions are keyed, and both act only on the lease that called
 * them: `request` takes the browser only when no *other* lease holds a tab on
 * it, and `done` is refused unless the calling lease is the one that
 * asked — so a caller can neither interrupt somebody else's work nor end a
 * person's sign-in command mid-password. The unkeyed pair that could do those
 * things, `begin_sign_in` and `end_sign_in`, is deliberately not on this
 * surface at all.
 *
 * `browser_tab_close` is absent for a second, separate reason (§3.1): it
 * closed a caller's only tab while keeping the lease, producing a lease that
 * owned nothing and still consumed budget. It is gone rather than deprecated,
 * and it should not be reintroduced.
 *
 * **`reconcile` is absent, and `browser_doctor` landing here does not open a
 * door for it.** The two are the diagnosis and the remedy for the same
 * fault, so the obvious next edit is to surface the second beside the first,
 * and it must not be made. `reconcile` closes pages it has proved no live
 * lease owns — but **the proof is over the whole browser**, so a caller
 * invoking it acts on shared state every other caller depends on, and a bug
 * in that proof closes somebody else's tab. That is browser-scoped and
 * destructive, which `browser_scoped.never` (§7.3) makes a **build rule**:
 * adding it here does not start an argument, it fails the build.
 *
 * The line between them is not how useful they are — the remedy is more
 * useful — it is that **one only looks**. `browser_doctor` is admissible
 * because diagnosis cannot end anybody's work, and it stays admissible only
 * while that remains true of it. A later edit giving it a `fix: true`
 * argument would be `reconcile` wearing diagnosis's clothes and is the same
 * violation; §3.1's own rule covers it, since a destructive operation keeps
 * its own name rather than hiding under a parameter.
 */

/**
 * What a capture can and cannot be trusted to show (§3.11).
 *
 * ── A picture is the one result a caller cannot check against itself ─────
 *
 * Every other operation here returns something self-describing: a claim
 * returns a key, an evaluation returns a value, a refusal explains itself. A
 * capture returns a path to an image, and **an image of a half-rendered page
 * looks exactly like an image of a broken one.** There is no field in the
 * result to distrust, so a caller has nothing to weigh the picture against —
 * which makes a wrong conclusion from a capture both easy to reach and hard
 * to notice.
 *
 * The consequence is not hypothetical, and it is what puts this text on the
 * description rather than in a document: a field session captured a canvas
 * before it had drawn, read the dark frame as the page's real appearance, and
 * **reported a fault against an application that did not have one.** It was
 * caught only because a second measurement happened to disagree — which is
 * not a mechanism anything can rely on.
 *
 * ── Why settling does not already cover this ─────────────────────────────
 *
 * Every capture settles the page first, and settling is worth exactly what
 * §3.11 claims: it stops animations and transitions, hides the caret, and
 * waits for web fonts, so the same page yields the same pixels run to run.
 * **That is repeatability, not completeness.** It makes a moving page hold
 * still; it cannot make an unfinished page finish. A canvas that has not
 * drawn its first frame is not moving — it is absent — and holding it still
 * is not the same as waiting for it.
 *
 * ── Why this names a check rather than a duration ────────────────────────
 *
 * The tempting sentence is *"allow the page to settle first"*, and it is
 * advice a caller cannot act on: **the right wait is a property of the page,
 * not of this service**, and a caller that has never seen the page rendered
 * has no way to pick a number. Any figure written here would be wrong for
 * some page and would be trusted anyway, which is worse than saying nothing.
 *
 * So the guidance is a **check** instead — capture twice and compare, which
 * this tool can already express through `compare_to`. A caller can act on it
 * without knowing anything about the page in advance, and it answers the
 * question actually being asked, which is not *"has enough time passed"* but
 * *"has this stopped changing"*. Two identical frames are evidence; one frame
 * and a duration are an assumption.
 */
const CAPTURE_SETTLE_CAVEAT =
  'Captures are settled — animations stopped, fonts waited for — so a page yields the same ' +
  'pixels twice; that steadies a moving page but not one still drawing. A canvas ' +
  'or a deferred region can be captured before it has rendered, and the picture will look broken ' +
  'rather than early. When a frame looks wrong, capture again with compare_to ' +
  'and check it against the first: no difference means you see the page, not a moment of it. ' +
  'That stop is document-wide and stays: judge animation by its stylesheet rule, not computed style.';

/**
 * What settling does to a page's own account of its animations, for a caller
 * whose subject IS the animation.
 *
 * ── Why this is separate from the caveat above ──────────────────────────
 *
 * {@link CAPTURE_SETTLE_CAVEAT} answers *"is this frame the finished page"* —
 * a question about pixel stability, whose remedy is capturing twice with
 * `compare_to`. This answers a different one: *"is this page animating at
 * all"* — and the remedy is the opposite, because capturing again cannot help
 * when the thing being measured is what settling removed.
 *
 * ── The failure it exists to stop ────────────────────────────────────────
 *
 * Suppression is document-wide, so a settled page reports
 * `document.getAnimations().length === 0` and `animationDuration: 0s` on
 * every element — **which is exactly what a genuinely broken animation
 * reports.** A reviewer inspecting a loading bar read those values and
 * suspected the code under review before realising the capture machinery had
 * stopped the animation, not the page.
 *
 * ── Why it outlives the capture that caused it ──────────────────────────
 *
 * `settlePage` adds a **style tag to the document** (`real.ts`) rather than
 * toggling anything for the duration of one screenshot, and nothing removes
 * it. So the suppression is a property of the *tab* from the first capture
 * onwards, and a `read` or an `evaluate` made afterwards sees it too — which
 * is why this caveat is on those tools and not only on `browser_capture`. A
 * caller that evaluates first and captures second gets different answers from
 * the same expression, with nothing in either reply marking the change.
 *
 * That is the dangerous shape: the surface produces a confident, wrong answer
 * rather than an obviously missing one, so nothing prompts the caller to
 * doubt it. The measure is correct and deliberate — it is what makes captures
 * reproducible pixel-for-pixel — so the fix is saying so, not changing it.
 *
 * ── Why it names the alternative rather than only warning ───────────────
 *
 * A warning that stops at "you cannot trust this" leaves the caller with the
 * same question and no route to it. The stylesheet rule is declarative and
 * settling does not touch it, so it answers *whether an animation is defined*
 * — which is the answerable half. **Whether it is running is not observable
 * here at all**, and saying so plainly is better than leaving a caller to
 * infer it from a zero.
 */
const ANIMATION_SUPPRESSION_CAVEAT =
  'Capturing stops animation for the whole document and leaves it stopped, so afterwards ' +
  'getAnimations() is empty and animationDuration reads 0s however the page really behaves — ' +
  'identical to a broken animation. Read the stylesheet rule to confirm one is defined; whether ' +
  'it moves is not observable here, so do not report it broken on this.';

/**
 * What this tool's unit is wrong for, so a caller with the other job does not
 * reach for it anyway.
 *
 * ── The distinction this exists to draw ──────────────────────────────────
 *
 * `compare_to` answers *"did this page change since a moment ago, on this
 * same tab"* — a before-and-after over time, one lease, one running build.
 * That is a different question from *"how do these two builds differ"*,
 * where the two things being compared are not two moments of one tab but two
 * separate runs, often of separate processes. This surface's unit is one
 * lease holding one tab, which is the right shape for the first question and
 * the wrong one for the second: a two-build comparison wants something that
 * reads the scene or the DOM directly, not pixels from whichever tab happened
 * to be open.
 *
 * ── Why this is worth a sentence rather than leaving it to be inferred ────
 *
 * A caller framing its task as "compare two builds" will reach for whatever
 * on this surface has the word "compare" in it, and `compare_to` is the only
 * candidate. Nothing here refuses that call — a diff still runs and still
 * answers a real question about the two pixels it was given — so the caller
 * gets an answer that looks like the one it asked for while measuring
 * something else. A routing hint at the point of the call is the only thing
 * that can catch this before the wrong tool is already in use; there is no
 * refusal to word better; the call succeeds.
 */
const CAPTURE_BUILD_COMPARISON_CAVEAT =
  'For comparing two builds — not two moments of the one tab you hold — a tool reading the scene ' +
  'or DOM directly beats this one: this surface is one lease, one tab.';

/**
 * Where a returned path is rooted, so a caller can actually find the file
 * (§1.7a).
 *
 * ── The gap this closes ───────────────────────────────────────────────────
 *
 * `capture` and `read` never return bytes, only a path (§1.7a's own rule:
 * never absolute, never a caller-supplied path accepted back). The database
 * column and the code around it have always said what that path is relative
 * to — `BROKER_ARTIFACTS_ROOT` — but that fact lived in a doc comment and in
 * `SCHEMA.md`, neither of which a calling agent reliably reads. **The tool
 * description is the one surface it does read**, and until this returned a
 * path with nothing here saying what it was rooted at, a caller on a
 * different filesystem — or simply without the environment variable — was
 * handed a return value it could not use. Two feedback notes reported this
 * independently, which is the signal that it is not one caller's oversight.
 *
 * Kept to the one fact a caller needs — the environment variable's name —
 * rather than also pointing at `broker doctor`, which prints the same root
 * but is reachable only from a shell and would cost per-turn context for
 * every caller to save one that has a shell anyway.
 */
const ARTIFACT_ROOT_CAVEAT = 'The path is relative to BROKER_ARTIFACTS_ROOT.';

/** One argument a tool takes. */
export interface ToolArgument {
  readonly name: string;
  readonly type: 'string' | 'integer' | 'boolean' | 'object' | 'array';
  readonly required: boolean;
  /** For a calling agent. Short: this is per-turn context, not a manual. */
  readonly description: string;
  /**
   * On a folded tool, the actions this argument belongs to. Absent means every
   * action. A call naming the argument under any other action is refused by
   * name, together with the actions it does belong to (`resolveAction` in
   * `session.ts`), rather than forwarded and dropped.
   */
  readonly forActions?: readonly string[];
}

/** One tool on the surface. */
export interface ToolDefinition {
  /** The name a caller calls, exactly as `SCHEMA.md` §3.1 spells it. */
  readonly name: string;
  /**
   * The one service operation behind it. On a folded tool (one with
   * {@link actions}) this is the operation of the first action.
   */
  readonly operation: OperationName;
  /**
   * A folded tool: an `action` argument picks which service operation a call
   * performs, and each action keeps its own operation name so the ledger and
   * every rule keyed on the name still see them apart (`SCHEMA.md` §3.1).
   * The `action` argument is consumed by the tool layer and never reaches the
   * service.
   */
  readonly actions?: Readonly<Record<string, OperationName>>;
  readonly description: string;
  readonly arguments: readonly ToolArgument[];
}

/**
 * Every tool takes the key except the first and the two keyless readers at
 * the end — `browser_doctor` and `browser_profile_sessions` (§3.1, §3.17,
 * §3.19). `browser_status` is the one place the key is optional (§3.3).
 */
const LEASE_KEY: ToolArgument = {
  name: 'lease_key',
  type: 'string',
  required: true,
  description: 'Your lease key, from browser_claim. Every call carrying it extends the lease.',
};

/**
 * The key on `browser_status`, where it is the one place it is optional.
 *
 * ── Why this one argument stops being required ──────────────────────────
 *
 * **`browser_status` is the call a caller reaches for precisely when
 * something is already wrong**, and requiring the key made the diagnosis
 * conditional on the thing in trouble. Reported independently by two
 * sessions — one refused with `key.present` while trying to work out why the
 * `regular` browser was inert, one running it with a deliberately invalid key
 * just to see whether the channel was alive. Both graded it friction rather
 * than a defect, and the second report is the telling one: a caller reduced
 * to probing with a key it knows is wrong has no supported way to ask the
 * question it actually has.
 *
 * ── What the keyless answer may and may not contain ─────────────────────
 *
 * The objection to answering at all is real and is the reason this is scoped
 * rather than simply relaxed: a status call answerable without a key starts
 * to look like a read of *other callers'* state, which is the same
 * non-disclosure reasoning that governs `compare_to`
 * (`src/service/comparison.ts`) and keeps `reconcile` off this surface
 * entirely (§3.13).
 *
 * **So the keyless view is counts, never identities.** Per browser: whether
 * it is there. Pool-wide: the tab budget, how much of it is in use, and how
 * many callers are waiting. It carries no session identifier, no purpose, no
 * claim or tab identifier and no address — nothing that says *who* is holding
 * anything or *what for*. A caller learns that the pool is full; it does not
 * learn whose work filled it.
 *
 * That is not a new disclosure. `browser_claim` already hands a queued caller
 * its position and the queue depth (§2.5), which is the same class of fact
 * about the same shared resource.
 *
 * **Passing a key is unchanged in every respect**, including that it still
 * extends the lease. The lease-scoped answer is not reduced, reshaped or
 * deprecated by this; a keyless call is a second question, not a replacement
 * for the first.
 */
const OPTIONAL_LEASE_KEY: ToolArgument = {
  name: 'lease_key',
  type: 'string',
  required: false,
  description:
    'Your lease key, from browser_claim — where this lease stands, and the call extends it. ' +
    'Omit it to ask about the pool instead: which browsers are up, how much of the tab budget ' +
    'is in use, and how many callers are waiting. Omitting it extends nothing and names nobody.',
};

/**
 * The thirteen, in §3.1's order.
 *
 * The list is data rather than a switch statement for the same reason the
 * command table is: the conformance driver reads it to translate a neutral
 * case input into a tool call, so the tool a caller invokes and the tool the
 * parity suite drives are the same string.
 */
export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'browser_claim',
    operation: 'claim',
    description:
      'Ask for a lease on one browser tab. You get a tab, or a place in the queue — queued is an ' +
      'outcome, not a failure; poll browser_status until it turns active. One lease is one tab: ' +
      'call this again for a second.',
    arguments: [
      {
        name: 'session_id',
        type: 'string',
        required: true,
        description: 'Who you are. Attributed on captures and in the ledger; it is not a limit.',
      },
      {
        name: 'browser',
        type: 'string',
        // **Optional** (`DECISIONS.md` §13i): unstated resolves to the first
        // signed-in browser. The two wrong guesses are not symmetric —
        // defaulting to clean-room when a sign-in was wanted returns a login
        // redirect, a wrong page that looks like a right one, while
        // defaulting to signed-in returns a personalised page, which is the
        // page most callers were asking for.
        required: false,
        // **Row #66 lands here.** The description is the only place a calling
        // agent reliably reads, and 25 measured sessions hand-seeded tokens
        // into an isolated browser while the signed-in one sat unused. The
        // cookie-jar caveat is carried in the same string rather than left to
        // a refusal — and the default makes that more load-bearing, not less,
        // because a caller that states nothing never sees a refusal at all.
        description: BROWSER_CHOICE_GUIDANCE,
      },
      {
        name: 'purpose',
        type: 'string',
        required: true,
        description:
          'What this lease is for, in human words, 3-200 characters. Read by an operator ' +
          'deciding whether to revoke it.',
      },
      {
        name: 'storage_seed',
        type: 'array',
        required: false,
        description:
          'Up to 16 storage entries written into the origin before the first load. For a token ' +
          'obtained from an API rather than a login form. Written as data, never evaluated.',
      },
    ],
  },
  {
    name: 'browser_status',
    operation: 'status',
    description:
      'Where your lease stands — and the call that renews it. There is deliberately no separate ' +
      'renew tool: every keyed call extends the lease, and this is the one that does nothing ' +
      'else. Call it to keep a lease alive, and to poll a queued one. ' +
      'Without a lease key it answers about the pool instead — which browsers are up, how much ' +
      'of the tab budget is in use, how many are waiting — so you can still ask what is going on ' +
      'when you hold no lease or the one you hold has stopped working. Each browser is reported ' +
      'with its kind: an attached browser always reads as stopped with no discovery record, ' +
      "because it is a person's own browser that this service never launches — the kind is why, " +
      'not a fault. For which precondition is actually broken, and what to do about it, use ' +
      'browser_doctor.',
    arguments: [OPTIONAL_LEASE_KEY],
  },
  {
    name: 'browser_release',
    operation: 'release',
    description:
      'Give back whatever you hold — your tab, or your place in the queue. Do this when you are ' +
      'done rather than letting the lease lapse: it frees capacity for the next caller ' +
      'immediately. Releasing twice is fine.',
    arguments: [LEASE_KEY],
  },
  {
    name: 'browser_tab_replace',
    operation: 'tab_replace',
    description:
      'Discard this lease’s tab and open a fresh one, keeping the lease and its expiry. ' +
      'For a tab that has stopped responding — a wedged page cannot be fixed by navigating, ' +
      'because navigating is a request to that page. For a working tab use browser_navigate, ' +
      'which is cheaper.',
    arguments: [LEASE_KEY],
  },
  {
    name: 'browser_navigate',
    operation: 'navigate',
    description:
      'Point your tab at an address. Returns the final address after redirects — which is not ' +
      'always the address you asked for, and is the field to check when you need to know ' +
      'whether something sent you elsewhere — plus the title and the status. ' +
      'It does NOT take a snapshot: use browser_read for one.',
    arguments: [
      LEASE_KEY,
      {
        name: 'url',
        type: 'string',
        required: true,
        description:
          'Ordinary web traffic or a blank page. A local-file address is refused: it would turn ' +
          'a browser lease into a read of the machine’s filesystem.',
      },
      {
        name: 'wait_ms',
        type: 'integer',
        required: false,
        description:
          'How long the navigation may take before it is abandoned, in whole milliseconds. ' +
          'A bound, not a pause: the call returns as soon as the page is there, so a larger ' +
          'value costs nothing on a page that loads quickly and two calls differing only in ' +
          'this argument tell you nothing about how long the page was given to settle. ' +
          'It bounds the load only, and does not wait for work the page starts afterwards, so ' +
          'a canvas or a lazily-loaded region can still be unfinished when this returns; see ' +
          'browser_capture on how to tell. ' +
          'At most the lease lifetime, because a wait outliving the lease would hold the tab ' +
          'past the point it becomes reclaimable; the refusal names the accepted range. ' +
          'Omit it to leave the browser default in force.',
      },
    ],
  },
  {
    name: 'browser_act',
    operation: 'act',
    // The verb list is joined from `PAGE_ACTIONS` (`../browser/driver.ts`)
    // rather than typed out here, so the description and the refusal §3.8
    // owes cannot drift apart the way they once did: `fill_form` and `drag`
    // were both real, implemented `PAGE_ACTIONS` entries, but this
    // description named only the other ten, so an agent reading only its own
    // tool list — the one surface it reliably reads — had no way to learn
    // either verb existed. Adding a verb to `PAGE_ACTIONS` now updates this
    // description for free; there is no second list to remember.
    description:
      `Do one thing to the page: ${PAGE_ACTIONS.join(', ')}. Element references come from a ` +
      'snapshot. Returns a fresh snapshot after every change, because your next reference has ' +
      'to come from the page as it is now. A press of a view-moving key acts wherever the page ' +
      'already holds focus — its ref, if it names one, is not focused first.',
    arguments: [
      LEASE_KEY,
      {
        name: 'action',
        type: 'string',
        required: true,
        description: 'One of the verbs above. An unknown verb is refused with the full list.',
      },
      // **The no-reference route is named here because this is where a caller
      // stuck without one is standing.** `press` has always gone to
      // `page.keyboard` when no target is given, which is a real way to drive
      // a page that has no reference to offer — but nothing said so. The
      // refusals only ever say a reference is required, which is unfollowable
      // advice when there is no reference to be had, and a caller discovered
      // this path by accident after abandoning the verb entirely.
      {
        name: 'target',
        type: 'string',
        required: false,
        description:
          'The element reference, from a snapshot, where the action needs one. Without one, ' +
          'press sends the key to whatever the page has focused — so Tab, then press, drives a ' +
          'page you have no reference for. A snapshot marks the focused node [active].',
      },
      {
        name: 'value',
        type: 'string',
        required: false,
        description:
          'What to type, select, or answer a dialog with. For a password or other credential on a ' +
          'type or fill, send {{secret:NAME}} as the whole value instead of the secret itself: ' +
          'the service resolves it, types it only into a matching field on an origin it is ' +
          'bound to, and scrubs it from everything this tab returns. Refused if no resolver ' +
          'is configured.',
      },
      // **The door for the four verbs a flat string cannot describe.**
      //
      // `emulate`, `fill_form`, `drag` and `dialog`-with-prompt-text were
      // implemented, validated, and already parsed by the bridge, and yet
      // uncallable from here: this list declared only `action`, `target` and
      // `value`, and none of them can carry an object, an array, or a second
      // element reference. `additionalProperties: false` then turned that
      // silence into a refusal — which is the better failure, but a failure
      // either way. Two reviewers in different repos independently guessed
      // the same three shapes for `emulate` and were refused identically,
      // and both downgraded their own reduced-motion evidence in writing
      // because of it.
      //
      // The fix is a declaration, not a feature: `actionFrom`
      // (`../service/bridge.ts`) already opens with a whole-request
      // passthrough for the in-process caller that writes the service's own
      // spelling. The seam was built and reachable; it was simply never
      // declared. Declaring it costs **one** argument and fixes all four
      // verbs, where an argument per field would have cost six — and
      // `SCHEMA.md` §3.1 is explicit that "surface area is a standing tax
      // and the list is short on purpose", paid by every connected session
      // on every turn.
      //
      // **The description carries the shape deliberately, and at length for
      // this surface.** `request` is a structured escape hatch, so a caller
      // who cannot guess its contents is no better off than one refused
      // outright. The refusals are the other half of that job (they still
      // name the CLI flag and not this argument) and are tracked separately;
      // until they land, this text is the only place an agent can learn the
      // shape — and it is the one surface an agent reliably reads each turn.
      // `upload`'s own argument rather than a shape inside `request`, because
      // a list of strings is a thing this surface can declare directly — and
      // the verb is unusable without it, which is the distinction the note
      // above draws between an escape hatch and a declaration. The description
      // carries the root, because the first thing a caller meets on an
      // installation that has not configured one is a refusal, and the second
      // thing should not be a guess about what a path is relative to.
      {
        name: 'paths',
        type: 'array',
        required: false,
        description:
          'For "upload": the files to attach, each named RELATIVE to the upload root an ' +
          'operator configured (BROKER_UPLOAD_ROOT). An absolute path, a drive letter, a share ' +
          'prefix and anything climbing out with ".." are each refused, and so is every file ' +
          'outside that root — including one reached through a link inside it. Target the ' +
          '<input type=file>, or the visible <label> around it: the real input is usually ' +
          'hidden and often carries no reference at all.',
      },
      // **Declared because the retry path needs a route, and an agent must
      // be able to see why it usually has none.** A consequential step on an
      // attached browser comes back `attached.needs_owner`; the answer is
      // `browser_sign_in`, not a re-ask. The only legitimate carrier of an
      // owner grant is a caller on the operator side — the side holding the
      // signing secret — retrying the exact step the owner approved. An
      // agent sending a value here has nothing to send unless it can read the
      // signing secret (a boundary only where it cannot — `DECISIONS.md`
      // §13o), and an unverifiable one is refused `attached.grant_invalid`,
      // never allowed.
      {
        name: 'owner_grant',
        type: 'string',
        required: false,
        description:
          'A one-time owner grant for a consequential step on an attached browser, supplied only ' +
          'by the operator side when retrying the exact step the owner approved. It answers one ' +
          'call on one lease for one named control on one host, then it is spent. Leaving it out ' +
          'is normal: a consequential step on an attached browser comes back with an ask for the ' +
          "owner's approval, and you answer it as that refusal says, with owner_grant " +
          '"approval:<id>" or "decline:<id>".',
      },
      {
        name: 'request',
        type: 'object',
        required: false,
        description:
          "The whole action, in the service's own spelling, for the verbs whose input a flat " +
          'string cannot express. Send it INSTEAD of action/target/value, repeating the verb ' +
          'inside it: {"action":"emulate","preferences":{"reducedMotion":"reduce"}} — also ' +
          '"colourScheme":"dark" and "forcedColours":"active". The other three: ' +
          '{"action":"fill_form","fields":[{"ref":"e12","value":"a"}]}, ' +
          '{"action":"drag","ref":"e1","targetRef":"e2"}, and ' +
          '{"action":"dialog","response":{"accept":true,"promptText":"text"}}. ' +
          'Every other verb is simpler through action/target/value. Note that an emulated ' +
          'preference is scoped to this connection, so emulate and then read on the same lease; ' +
          'and read motion with browser_evaluate BEFORE any capture on that tab, because a ' +
          'capture suppresses animation document-wide and cannot be undone.',
      },
    ],
  },
  {
    name: 'browser_read',
    operation: 'read',
    description:
      'Read the page: the accessibility snapshot by default, or the console, network or cookies ' +
      'on request. Written to disk and returned as a path, so you pay for the part you open ' +
      'rather than for all of it. ' +
      ANIMATION_SUPPRESSION_CAVEAT +
      ' ' +
      ARTIFACT_ROOT_CAVEAT,
    arguments: [
      LEASE_KEY,
      {
        name: 'what',
        type: 'string',
        required: false,
        description:
          '"snapshot" (default), "console", "network" or "cookies". "network" lists every ' +
          'request, numbered, with the status it was answered with, or FAILED, or PENDING if ' +
          'it had not answered yet.',
      },
      // Named for what it does to the FILE rather than to the answer, because
      // the return is a path either way — a caller expecting matching lines
      // back inline is a caller who will think this did nothing.
      {
        name: 'find',
        type: 'string',
        required: false,
        description:
          'Narrow the snapshot to matching lines plus their parents, which are what identify a ' +
          'node ("listitem" under list "Footer"). Plain text matches anywhere, ignoring case; ' +
          '/slashes/ make it a regular expression. Still returns a path, not the lines.',
      },
      {
        name: 'inline',
        type: 'boolean',
        required: false,
        description:
          'Return the artefact text back in the answer instead of leaving you to open the file. ' +
          'Works for every kind. A big page is cheaper to search with find first; with inline and ' +
          'find together you get the matches straight back. The file is still written and its path ' +
          'still comes back, so paging to the end does not strand you.',
      },
      {
        name: 'offset',
        type: 'integer',
        required: false,
        description:
          'With inline: the character to start at. Page with the nextOffset the answer reports. ' +
          'Means nothing without inline, and is refused rather than ignored.',
      },
      {
        name: 'limit',
        type: 'integer',
        required: false,
        description:
          'With inline: the most characters to return. Default 4,000; maximum 16,000. The whole ' +
          'answer reports total and hasMore so you know what remains.',
      },
    ],
  },
  {
    name: 'browser_evaluate',
    operation: 'evaluate',
    description:
      'Evaluate an expression in the page and get its value back. For a fact about the page that ' +
      'the snapshot does not carry. The length limit is on the expression source, not on data it ' +
      'fetches or moves — a short expression can drive a file upload of any size. On an ' +
      'attached browser the owner must approve the exact expression first. ' +
      ANIMATION_SUPPRESSION_CAVEAT,
    arguments: [
      LEASE_KEY,
      {
        name: 'expression',
        type: 'string',
        required: true,
        description:
          'The expression. Bounded in length; an over-long one is refused. The bound is on this ' +
          'source text, not on data the expression fetches or moves.',
      },
      // The same operator-side retry carrier `browser_act` declares, for the
      // same reason: an expression on an attached browser answers
      // `attached.needs_owner` until the owner has approved this exact text.
      {
        name: 'owner_grant',
        type: 'string',
        required: false,
        description:
          'A one-time owner grant for this exact expression on an attached browser, supplied ' +
          'only by the operator side when retrying what the owner approved. Leaving it out is ' +
          'normal.',
      },
    ],
  },
  {
    name: 'browser_capture',
    operation: 'capture',
    description:
      'Take a picture of the page — or, naming an earlier capture, what changed since it. Returns ' +
      'paths relative to BROKER_ARTIFACTS_ROOT, never the image. Selector and full page are ' +
      'exclusive. Never refused for cost. ' +
      // The animation-suppression trap is folded into CAPTURE_SETTLE_CAVEAT
      // rather than appended as a second constant: both describe settling, so
      // two constants here repeated the premise twice and pushed this
      // description past the ceiling §3.1 holds it to. `browser_read` and
      // `browser_evaluate` carry the standalone caveat, because neither of
      // them mentions settling at all otherwise.
      //
      // The artefact root is folded into "Returns paths" above for the same
      // reason, rather than appended as ARTIFACT_ROOT_CAVEAT: this description
      // already carries three caveats, and a fourth sentence took it to 944
      // against the 900 ceiling. Both facts survive; only the duplicated
      // sentence stem is gone. `browser_read` carries the standalone constant,
      // because its own text says only "returned as a path".
      CAPTURE_SETTLE_CAVEAT +
      ' ' +
      CAPTURE_BUILD_COMPARISON_CAVEAT,
    arguments: [
      LEASE_KEY,
      {
        name: 'selector',
        type: 'string',
        required: false,
        description: 'Capture one element rather than the viewport.',
      },
      {
        name: 'full_page',
        type: 'boolean',
        required: false,
        description: 'Capture the whole scrollable page. Not combinable with a selector.',
      },
      {
        name: 'compare_to',
        type: 'string',
        required: false,
        description:
          'An earlier capture to diff against. The diff rides here rather than being its own tool.',
      },
      // The proof that a `compare_to` capture taken under an **ended claim**
      // is the caller's own. A release ends a claim and a re-claim mints a
      // new one, and nothing stored links the two, so the key in hand says
      // nothing about the earlier claim — the earlier key is the one thing a
      // caller has that a stranger cannot forge, and presenting it *is* the
      // proof (ownership is checked against the stored hash of it, never
      // asserted).
      //
      // **Any key that is not the one that took the capture is answered
      // exactly like no key at all** — the same non-disclosing sentence, so
      // probing with guessed keys tells an attacker nothing it did not already
      // know. That is the same reasoning that governs `compare_to` itself
      // (§1.9).
      //
      // The declaration is what makes the capability reachable on this route:
      // the surface refuses undeclared arguments by name, so a proof argument
      // left undeclared turns a working capability into a refusal that says
      // the argument does not exist.
      {
        name: 'compare_to_key',
        type: 'string',
        required: false,
        description:
          'With compare_to: the lease key of the earlier claim that took it — the proof the ' +
          'capture is yours even after that claim has ended. Any other key is answered exactly ' +
          'like no key at all.',
      },
      {
        name: 'tier',
        type: 'string',
        required: false,
        description:
          '"detail" or "max" for a higher resolution. Omit for the default — there is no way to ' +
          'ask for the default by name. "max" also requires reason. **A tier raises the LONGEST ' +
          'edge, not the width**, so on a full_page capture of a page taller than it is wide the ' +
          'height takes the whole budget and the width stays small at every rung — a 1030px-wide ' +
          'page 6400px tall is about 165px wide by default and about 414px wide at "max". For ' +
          'legible text on a tall page, capture a selector instead, or read the page as text.',
      },
      {
        name: 'reason',
        type: 'string',
        required: false,
        description:
          'Free text, 8-200 characters, recorded, never refused — why this capture needed more ' +
          'than the default tier. Required with tier="max".',
      },
    ],
  },
  {
    name: 'browser_download',
    operation: 'download',
    description:
      "Fetch a file this page links, with the page's own credentials, and save it as an artifact of " +
      'this lease. Returns the name, the recorded path, the byte count, the sha256 and the source host — never ' +
      "the bytes. Only the lease's own tab, and only up to the size cap; on a signed-in attached browser, " +
      'also only where acting on that site is allowed. Files a page only makes when clicked, serves from a ' +
      'POST, builds as a blob URL, blocks with its own origin policy, or hands out as a one-time link cannot ' +
      'be fetched.',
    arguments: [
      LEASE_KEY,
      {
        name: 'url',
        type: 'string',
        required: true,
        description:
          'The file address — absolute, or relative to the page it is read from. Only http(s) is ' +
          'accepted; a file, data or script address is refused.',
      },
      {
        name: 'label',
        type: 'string',
        required: false,
        description:
          'A word to put in front of the saved name, so two files from one page tell each other apart. ' +
          'It is a label, never a location.',
      },
    ],
  },
  {
    name: 'browser_sign_in',
    operation: 'sign_in',
    // The two halves of asking a person to sign in, folded under `action`.
    // Each action keeps its own service operation (`sign_in`, `sign_in_done`),
    // so the ledger and the arbitration rules keyed on the operation name
    // still see them apart; only the agent-facing surface is one tool.
    actions: { request: 'sign_in', done: 'sign_in_done', saved_login: 'sign_in_saved' },
    // **Row #67 lands here, and §3.2's sentence is the reason.** The
    // description is the only place a calling agent reliably reads, and the
    // measured failure this tool exists to end is one no refusal can reach: a
    // caller that hits a login wall and never learns it could ask. §1.2
    // counted 25 sessions hand-seeding tokens into an isolated browser rather
    // than asking, so the alternative is named explicitly — the way the
    // refusals do — rather than left to be inferred from the tool existing.
    description:
      'Hit a login wall — or need a step done that only the owner should do (a consequential ' +
      'step on an attached browser comes back attached.needs_owner) — ask the person to do it, ' +
      'on the tab you already have. Do NOT abandon ' +
      'the task and do NOT fabricate a session by seeding tokens or cookies — ask. ' +
      'On an attached browser, try action "saved_login" first: it signs in with a saved login ' +
      '(needs login, its label) without the password reaching you; refused or no saved login, ' +
      'ask. It answers outcome signed_in, wrong_password, code_needed, human_check or unclear, ' +
      'and is not to be repeated after wrong_password. ' +
      'action is required: "saved_login", or "request" asks (needs what; takes the browser only while no other ' +
      'lease holds a tab on it), "done" is for when the person says they are finished (only the ' +
      'lease that asked can call it; it gives the browser back and keeps your lease and tab). ' +
      'Your lease and your tab survive the wait: keep calling browser_status while the person ' +
      'signs in. The result carries a sentence to relay to them. If nobody answers, the request ' +
      'lapses and the browser serves others again — you keep your tab either way.',
    arguments: [
      {
        name: 'action',
        type: 'string',
        required: true,
        description:
          '"saved_login" to sign in with a saved login, "request" to ask the person to sign in, ' +
          '"done" once they say they have.',
      },
      LEASE_KEY,
      {
        name: 'login',
        type: 'string',
        required: false,
        forActions: ['saved_login'],
        description:
          'Only with action "saved_login", where it is required: the label of the saved login.',
      },
      {
        name: 'login_ticket',
        type: 'string',
        required: false,
        forActions: ['saved_login'],
        description:
          'Only with action "saved_login". Added by the app that holds the saved logins; never ' +
          'write it yourself.',
      },
      {
        name: 'what',
        type: 'string',
        required: false,
        forActions: ['request'],
        description:
          'Only with action "request", where it is required. What they are signing into, 3-200 ' +
          'characters, relayed to them verbatim. Name the site or account — "the account ' +
          'dashboard" — not the step you are on.',
      },
      {
        name: 'request_seconds',
        type: 'integer',
        required: false,
        forActions: ['request'],
        description:
          'Only with action "request". Ask for a shorter wait than the default. Capped, never ' +
          'extended; the wait you actually got comes back on the response.',
      },
    ],
  },
  {
    name: 'browser_doctor',
    operation: 'doctor',
    // **This is the one tool on the surface that reads and does not write**,
    // and that is the entire reason it is allowed to exist here. See
    // `isWriteOperation` in `../adapter/operations.ts` for the predicate, and
    // §3.17 for the argument. The remedies it names are commands a *person*
    // runs; naming them is not the same as offering them, and the difference
    // is load-bearing rather than pedantic — `broker reconcile` closes pages
    // across a whole browser, so a caller that could run it could end another
    // caller's work.
    description:
      'Why is the browser not working? Checks every precondition separately — the store, the ' +
      'browsers, their tabs, the roots, an abandoned sign-in, tabs stranded by a crashed session ' +
      '— and reports each with what to do about it. No lease needed: the caller most likely to ' +
      'need this is the one that cannot get a working tab. It only looks. Fixing anything it ' +
      'finds is a command a person runs, and the report names which one.',
    arguments: [],
  },
  {
    name: 'browser_profile_sessions',
    operation: 'profile_sessions',
    // **The second tool on the surface that reads and does not write**, and
    // the second that needs no lease. The argument it owes for that is the
    // one `browser_doctor` made (§3.17), and §3.19 carries it in full,
    // including the `site`-argument-on-`browser_doctor` shape that was
    // weighed and rejected. What makes it admissible is the same kind of
    // condition: **the question has to be asked before the caller holds
    // anything** — navigating a stale profile is what wipes the leftovers,
    // so the check that answers it cannot sit behind a lease, and cannot
    // launch the browser that would take the profile's lock.
    description:
      'Does the signed-in browser’s profile hold a live session for a site? Ask this BEFORE ' +
      'navigating: navigating a stale profile wipes the leftovers, and this is what tells you ' +
      'not to. No lease needed, no browser started, nothing written — it reads the profile’s ' +
      'cookie store off disk and answers with the cookies the browser would send to that host ' +
      '(names, hosts, expiries, flags — never values) and the evidence verdict. A running ' +
      'browser holds the store locked, so the answer is then undetermined: close it and ask ' +
      'again. Answers for the signed-in browser only.',
    arguments: [
      {
        name: 'origin',
        type: 'string',
        required: true,
        description:
          'The site to ask about: a hostname (example.com) or an http(s) address — a port, ' +
          'path or query is dropped, because a cookie is keyed by host. Counted are the ' +
          'cookies the browser would send to this host: its own, plus the domain cookies set ' +
          'for it or for any domain under it.',
      },
    ],
  },
];

/**
 * The tools, by name.
 *
 * Built once rather than searched linearly per call, and exported so the
 * surface and its tests look a tool up the same way.
 */
export const TOOLS_BY_NAME: ReadonlyMap<string, ToolDefinition> = new Map(
  TOOL_DEFINITIONS.map((tool) => [tool.name, tool]),
);

/** Every operation this surface offers, read from the tool table. */
export const TOOL_OPERATIONS: readonly OperationName[] = TOOL_DEFINITIONS.flatMap((tool) =>
  tool.actions === undefined ? [tool.operation] : Object.values(tool.actions),
);

/**
 * Operations the surface offers, named so a test can compare by name.
 *
 * `MILESTONES.md` records a hollow test that "iterated a list rather than
 * naming its entries, so deleting an entry stayed green". A test comparing
 * this against {@link OPERATION_NAMES} by name catches a deletion; one
 * comparing lengths does not.
 */
export const OPERATIONS_WITH_TOOLS: readonly OperationName[] = OPERATION_NAMES.filter((operation) =>
  TOOL_OPERATIONS.includes(operation),
);
