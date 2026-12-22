// What an attached session learns about the page before it acts — the real
// readers behind the gate's inputs, kept apart from the session so each one
// can be run against a real page on its own.
//
// ── Why this is its own module ──────────────────────────────────────────
//
// The gate is a pure function of the facts it is handed, and the session's
// rows inject those facts through probes, because the fake relay cannot
// complete a page evaluate. That leaves one gap a table of injected facts can
// never close: **the reader that produces them**. A gate that reads
// `inputType` is only as good as the code that fills `inputType` in, and a
// reader that forgot to ask (the focused-control read once returned a tag and
// a name and nothing else) looks exactly like a clean control. So the readers
// live here, take a `Page` or a `Locator`, and are exercised against a real
// browser; the session only decides what to do with their answers.
//
// Every in-page function below is **self-contained**: it is serialised and
// run in the page, so it may reference nothing from this module, and it
// returns plain data — the decision stays on this side of the bridge.
import type { Locator, Page } from 'playwright-core';

import type { ActTarget } from '../attach/gate.ts';

/** The page's host as the gate wants it, or empty when the url has none. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

// ── Reading through the debugger when the page will not be evaluated in ─────
//
// Playwright starts every evaluate by handing the page's own `eval` a string.
// A page that overrides `eval` with a function that throws — banking sites do —
// answers every evaluate with that throw, and a guard that cannot read what
// it is guarding must refuse. The debugger compiles what it is given and never
// asks the page, so the same self-contained functions can run there, in the
// library's own isolated world (which a page can neither see nor change): the
// data they return is identical, only the way they are started differs.

/** A line into one tab's debugger, wired by the session to its bridge. */
export interface DebuggerLine {
  /** Send one evaluation command to the tab's debugger. */
  send(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** The library's isolated-world contexts in the tab: the top document's, then every other frame's. */
  worlds(): { readonly top: number | undefined; readonly frames: readonly number[] };
  /** The address the session believes this tab is on. */
  url(): string;
}

interface RemoteObject {
  readonly value?: unknown;
}

function valueOfAnswer(answer: unknown): unknown {
  const body = (answer ?? {}) as {
    result?: RemoteObject;
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  };
  if (body.exceptionDetails !== undefined) {
    const detail = body.exceptionDetails.exception?.description ?? body.exceptionDetails.text;
    throw new Error(`the page read failed in the debugger: ${detail ?? 'no detail'}`);
  }
  return body.result?.value;
}

/**
 * Run an expression in the top document's isolated world, or in the page's own
 * world when the library has made no isolated one, and return its value.
 */
async function evaluateOnLine(line: DebuggerLine, expression: string, contextId?: number) {
  const context = contextId ?? line.worlds().top;
  // With no isolated world to run in, the expression would run in the page's
  // own world, where a page that has replaced its own functions answers for
  // itself. That is no read at all: the caller falls back to the page read,
  // which refuses on such a page.
  if (context === undefined) throw new Error('the library has made no isolated world in this tab');
  const answer = await line.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    contextId: context,
  });
  return valueOfAnswer(answer);
}

/**
 * Whether the tab this line reaches is on the address the session believes.
 * References restart in every tab, so a read that landed on a neighbouring
 * tab would describe another page's element under the same reference; the
 * address is the cheap proof it is the same page. A tab that cannot say, or
 * says something else, is no read.
 */
async function confirmTab(line: DebuggerLine): Promise<void> {
  const here = await evaluateOnLine(line, 'location.href');
  if (here !== line.url())
    throw new Error('the debugger reaches a different page than the session');
}

/** Run one self-contained function on the top document, optionally on a value. */
export async function evaluateViaDebugger<T>(
  line: DebuggerLine,
  fn: (...args: never[]) => T,
  arg?: unknown,
): Promise<T> {
  await confirmTab(line);
  const call = arg === undefined ? '' : JSON.stringify(arg);
  return (await evaluateOnLine(line, `(${fn.toString()})(${call})`)) as T;
}

/**
 * Run one self-contained function on the element a reference names, through
 * the debugger. **`found: false` is "this read cannot say"**, never an answer:
 * the reference is in no world the library has made, or more than one element
 * claims it, and the caller reads another way or refuses.
 *
 * The library names an element by writing the reference onto it, in its own
 * isolated world (`_ariaRef`), and resolves a reference by the same lookup. So
 * the element is found by asking that world for the one element that carries
 * the reference, and the function runs on that very node: the control that is
 * read is the control the call will act on, never a second lookup by name or
 * place that could land elsewhere. The search covers open shadow trees, as the
 * library's own snapshot does, and each frame in its own world.
 */
export async function readElementViaDebugger<T>(
  line: DebuggerLine,
  ref: string,
  fn: (element: unknown) => T,
): Promise<{ readonly found: true; readonly value: T } | { readonly found: false }> {
  await confirmTab(line);
  const { top, frames } = line.worlds();
  const expression = `(() => {
    const ref = ${JSON.stringify(ref)};
    const found = [];
    const visit = (root) => {
      const all = root.querySelectorAll('*');
      for (let i = 0; i < all.length; i += 1) {
        const element = all[i];
        if (element._ariaRef !== undefined && element._ariaRef.ref === ref) found.push(element);
        if (element.shadowRoot) visit(element.shadowRoot);
      }
    };
    visit(document);
    if (found.length === 0) return { found: false };
    if (found.length > 1) return { found: false, ambiguous: true };
    return { found: true, value: (${fn.toString()})(found[0]) };
  })()`;
  // Every world is asked, and an element that two of them claim is no answer:
  // the one the call will act on cannot be told from the other.
  let only: { value: T } | undefined;
  for (const context of [...(top === undefined ? [] : [top]), ...frames]) {
    const answer = (await evaluateOnLine(line, expression, context)) as
      { found: boolean; ambiguous?: boolean; value?: T } | undefined;
    if (answer?.ambiguous === true) return { found: false };
    if (answer?.found === true) {
      if (only !== undefined) return { found: false };
      only = { value: answer.value as T };
    }
  }
  return only === undefined ? { found: false } : { found: true, value: only.value };
}

// ── The in-page control read ───────────────────────────────────────────────

/** What the in-page read returns for one element, as plain data. */
export interface RawControl {
  readonly tag: string;
  readonly inputType?: string;
  readonly autocomplete?: string;
  readonly editable: boolean;
  readonly inFrame: boolean;
  readonly frameUrl: string;
  readonly hasShadowRoot: boolean;
  /** Every name the element answers to: its own, its descendants', and the element under its click point's. */
  readonly names: readonly string[];
  /** `name`, `id`, `placeholder` and `aria-label` — how a site names a field. */
  readonly attrNames: readonly string[];
  readonly ariaLabel?: string;
  readonly placeholder?: string;
  /** The element's visible text, short, when it is not a field holding someone's text. */
  readonly text?: string;
  readonly options?: readonly { readonly value: string; readonly label: string }[];
}

interface PageNode {
  tagName: string;
  type?: unknown;
  value?: unknown;
  isContentEditable?: boolean;
  form?: unknown;
  innerText?: string;
  shadowRoot?: unknown;
  ownerDocument: PageDocument;
  options?: ArrayLike<{ value: string; label?: string; text?: string }>;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  querySelectorAll(selector: string): ArrayLike<PageNode>;
  closest(selector: string): PageNode | null;
}

interface PageDocument {
  location: { href: string };
  defaultView: { top: unknown } | null;
  elementFromPoint(x: number, y: number): PageNode | null;
}

/**
 * The one in-page read of a control. `type` is read as the **property**
 * (the browser's own normalised answer, so `type=" PASSWORD"` is whatever the
 * browser really treats it as) and `autocomplete` as the attribute, verbatim;
 * names are gathered from the element, everything under it, and the element
 * that sits at its click point — a click lands on the pixel, not on the ref.
 */
export const READ_CONTROL = (element: unknown): RawControl => {
  const node = element as PageNode;
  const doc = node.ownerDocument;
  const tag = node.tagName.toLowerCase();
  let inputType = typeof node.type === 'string' ? node.type.toLowerCase() : undefined;
  // A `<button>` with no `type` reports `submit`, whether or not any form can
  // receive it. One with no form owner (not inside a form, no `form` attribute
  // naming one) and no explicit `type=submit` submits nothing: it is an
  // ordinary button, and a page's frames the broker cannot look into must not
  // turn every such button into a submit.
  if (
    tag === 'button' &&
    inputType === 'submit' &&
    (node.form === null || node.form === undefined) &&
    (node.getAttribute('type') ?? '').trim().toLowerCase() !== 'submit' &&
    node.getAttribute('form') === null
  ) {
    inputType = 'button';
  }
  const textTypes = ['text', 'search', 'email', 'url', 'tel', 'number'];
  const editable =
    node.isContentEditable === true ||
    tag === 'textarea' ||
    (tag === 'input' && textTypes.includes(inputType ?? ''));

  const names: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value !== 'string' || names.length >= 80) return;
    const trimmed = value.trim();
    if (trimmed !== '') names.push(trimmed.length > 300 ? trimmed.slice(0, 300) : trimmed);
  };
  const own = (n: PageNode): void => {
    add(n.getAttribute('aria-label'));
    add(n.getAttribute('title'));
    add(n.getAttribute('alt'));
    if (n.tagName.toLowerCase() === 'input') {
      const kind = typeof n.type === 'string' ? n.type.toLowerCase() : '';
      if (kind === 'submit' || kind === 'button' || kind === 'reset' || kind === 'image') {
        add(n.value);
      }
    }
  };

  // A `<select>`'s text is every option it offers, not what the control is
  // called: its options are read separately, and the one chosen is what the
  // `select` verb is judged on.
  own(node);
  if (!editable && tag !== 'select') add(node.innerText);
  const below = node.querySelectorAll('*');
  for (let i = 0; i < below.length && i < 300; i += 1) {
    const child = below[i];
    if (child !== undefined) own(child);
  }

  // The element a click at this one's centre would land on. A wrapper with
  // no name of its own is clicked at its middle, which is the button inside
  // it — or an overlay laid over it, or a frame.
  let covered = false;
  const box = node.getBoundingClientRect();
  if (box.width > 0 && box.height > 0) {
    const hit = doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    if (hit !== null && hit !== node) {
      const hitTag = hit.tagName.toLowerCase();
      if (hitTag === 'iframe' || hitTag === 'frame') covered = true;
      own(hit);
      if (hitTag !== 'input' && hitTag !== 'textarea') add(hit.innerText);
      const holder = hit.closest(
        'button, a, [role="button"], [role="link"], [role="menuitem"], input[type="submit"], input[type="button"]',
      );
      if (holder !== null && holder !== hit) {
        own(holder);
        add(holder.innerText);
      }
    }
  }

  const attrNames: string[] = [];
  for (const attribute of ['name', 'id', 'placeholder', 'aria-label']) {
    const value = node.getAttribute(attribute);
    if (value !== null && value.trim() !== '') attrNames.push(value.trim().slice(0, 200));
  }

  let options: { value: string; label: string }[] | undefined;
  if (tag === 'select' && node.options !== undefined) {
    options = [];
    for (let i = 0; i < node.options.length && i < 200; i += 1) {
      const option = node.options[i];
      if (option !== undefined) {
        options.push({
          value: option.value,
          label: (option.label ?? option.text ?? '').trim().slice(0, 200),
        });
      }
    }
  }

  const view = doc.defaultView;
  const text =
    !editable && tag !== 'select' && typeof node.innerText === 'string'
      ? node.innerText.trim()
      : '';
  const ariaLabel = node.getAttribute('aria-label');
  const placeholder = node.getAttribute('placeholder');
  return {
    tag: covered ? 'iframe' : tag,
    ...(inputType === undefined ? {} : { inputType }),
    ...(node.getAttribute('autocomplete') === null
      ? {}
      : { autocomplete: node.getAttribute('autocomplete') as string }),
    editable,
    inFrame: view !== null && view !== view.top,
    frameUrl: doc.location.href,
    hasShadowRoot: node.shadowRoot !== null && node.shadowRoot !== undefined,
    names,
    attrNames,
    ...(ariaLabel === null ? {} : { ariaLabel }),
    ...(placeholder === null ? {} : { placeholder }),
    ...(text === '' ? {} : { text: text.slice(0, 80) }),
    ...(options === undefined ? {} : { options }),
  };
};

// ── The snapshot's view of the same control ────────────────────────────────

/** What the page snapshot says about one ref: its role, its name, and every text under it. */
export interface SnapshotControl {
  readonly role?: string;
  readonly name?: string;
  /** The `: text` tail of the control's own line — the whole name of a clickable `div`. */
  readonly ownText?: string;
  /** The names and texts of the control and everything beneath it, in order. */
  readonly texts: readonly string[];
}

interface ParsedLine {
  readonly indent: number;
  readonly role?: string;
  readonly name?: string;
  readonly tail?: string;
  readonly refs: readonly string[];
}

// Roles whose `: tail` is the value someone typed, not a name: a message box
// that reads "please send" is not a control called Send.
const VALUE_ROLES: readonly string[] = ['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider'];

function unquote(text: string): string {
  if (text.length > 1 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text) as string;
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.length > 1 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return text;
}

function parseSnapshotLine(line: string): ParsedLine | undefined {
  const lead = /^(\s*)-\s+(.*)$/.exec(line);
  if (lead === null) return undefined;
  const indent = (lead[1] ?? '').length;
  const rest = lead[2] ?? '';
  const roleMatch = /^([A-Za-z][\w-]*)/.exec(rest);
  if (roleMatch === null) return { indent, refs: [] };
  let cursor = roleMatch[0].length;
  const role = (roleMatch[1] ?? '').toLowerCase();

  let name: string | undefined;
  const quoted = /^\s*"((?:[^"\\]|\\.)*)"/.exec(rest.slice(cursor));
  if (quoted !== null) {
    name = unquote(`"${quoted[1] ?? ''}"`);
    cursor += quoted[0].length;
  }
  const attributes = /^(?:\s*\[[^\]]*\])*/.exec(rest.slice(cursor));
  const attributeText = attributes?.[0] ?? '';
  cursor += attributeText.length;
  const refs = [...attributeText.matchAll(/\[ref=([^\]]+)\]/g)].map((m) => m[1] ?? '');

  let tail: string | undefined;
  const colon = /^\s*:(?:\s(.*))?$/.exec(rest.slice(cursor));
  if (colon !== null && colon[1] !== undefined && colon[1].trim() !== '') {
    tail = unquote(colon[1].trim());
  }
  return {
    indent,
    role,
    refs,
    ...(name === undefined ? {} : { name }),
    ...(tail === undefined ? {} : { tail }),
  };
}

/**
 * One ref's line and everything nested under it, out of a whole-page
 * snapshot. **One snapshot serves every ref of a call**: the library
 * resolves a ref against the *last* snapshot taken in that frame, and a
 * snapshot of one element becomes that frame's whole ref map, holding only the element's subtree, so
 * reading the second ref of a drag or a form after the first would find it
 * gone. The ref is matched in the line's **attribute** position only — text
 * a page puts on the screen that happens to read `[ref=e7]` names nothing.
 */
export function readSnapshotControl(snapshot: string, ref: string): SnapshotControl | undefined {
  const lines = snapshot.split('\n');
  let start = -1;
  let head: ParsedLine | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseSnapshotLine(lines[i] ?? '');
    if (parsed?.refs.includes(ref)) {
      start = i;
      head = parsed;
      break;
    }
  }
  if (head === undefined) return undefined;

  const valueRole = head.role !== undefined && VALUE_ROLES.includes(head.role);
  const texts: string[] = [];
  const take = (parsed: ParsedLine, ownValue: boolean): void => {
    if (parsed.name !== undefined) texts.push(parsed.name);
    if (parsed.tail !== undefined && !ownValue) texts.push(parsed.tail);
  };
  take(head, valueRole);
  // A list box or combo box holds options, which are what it offers rather
  // than what it is called; the `select` verb is judged on the option chosen.
  const holdsOptions = head.role === 'combobox' || head.role === 'listbox';
  for (let i = start + 1; !holdsOptions && i < lines.length; i += 1) {
    const parsed = parseSnapshotLine(lines[i] ?? '');
    if (parsed === undefined) continue;
    if (parsed.indent <= head.indent) break;
    take(parsed, parsed.role !== undefined && VALUE_ROLES.includes(parsed.role));
  }
  return {
    ...(head.role === undefined ? {} : { role: head.role }),
    ...(head.name === undefined ? {} : { name: head.name }),
    ...(head.tail === undefined || valueRole ? {} : { ownText: head.tail }),
    texts,
  };
}

// ── Facts for the gate ─────────────────────────────────────────────────────

/** The gate's view of one control: the in-page read, joined with what the snapshot says. */
export function controlFacts(raw: RawControl, snap?: SnapshotControl): ActTarget {
  const accessibleName =
    snap?.name ?? snap?.ownText ?? raw.ariaLabel ?? raw.placeholder ?? raw.text;
  const names = [...new Set([...raw.names, ...(snap?.texts ?? [])])].slice(0, 60);
  const role =
    snap?.role ??
    (raw.editable && raw.tag !== 'input' && raw.tag !== 'textarea' ? 'textbox' : undefined);
  return {
    tag: raw.tag,
    ...(accessibleName === undefined || accessibleName === '' ? {} : { accessibleName }),
    ...(role === undefined ? {} : { role }),
    ...(raw.autocomplete === undefined || raw.autocomplete === ''
      ? {}
      : { autocomplete: raw.autocomplete }),
    ...(raw.inputType === undefined ? {} : { inputType: raw.inputType }),
    ...(raw.editable ? { editable: true } : {}),
    ...(names.length === 0 ? {} : { names }),
    ...(raw.attrNames.length === 0 ? {} : { attrNames: raw.attrNames }),
    ...(raw.inFrame ? { frameHost: hostOf(raw.frameUrl) } : {}),
    ...(raw.options === undefined ? {} : { options: raw.options }),
  };
}

/** One named ref's facts: the control read in the page, and its line in the page snapshot. */
export async function readControlFacts(
  locator: Locator,
  snapshot?: string,
  ref?: string,
  line?: DebuggerLine,
): Promise<ActTarget> {
  let raw: RawControl | undefined;
  if (line !== undefined && ref !== undefined) {
    try {
      const viaDebugger = await readElementViaDebugger(line, ref, READ_CONTROL);
      if (viaDebugger.found) raw = viaDebugger.value;
    } catch {
      // The debugger read could not be made; the page read below still can on
      // a page that lets itself be evaluated in, and refuses on one that does not.
    }
  }
  raw ??= await locator.evaluate(READ_CONTROL);
  const snap =
    snapshot === undefined || ref === undefined ? undefined : readSnapshotControl(snapshot, ref);
  return controlFacts(raw, snap);
}

/**
 * What a `press` that names no ref reaches: the focused control's facts, or
 * `null` when the read cannot say. **The same read a named ref gets**, so
 * the focused control's type and `autocomplete` are known to the gate and a
 * password box with the cursor in it is a password box. A frame or an open
 * shadow host answers `null`: the control that matters is behind a boundary
 * this read cannot enter. Nothing focused, or the page itself, answers a
 * plain non-control.
 */
export async function readFocusedControl(
  page: Page,
  line?: DebuggerLine,
): Promise<ActTarget | null> {
  if (line !== undefined) {
    try {
      await confirmTab(line);
      const raw = (await evaluateOnLine(line, FOCUSED_RAW_EXPRESSION)) as RawControl | null;
      return raw === null ? { tag: 'body' } : focusedFacts(raw);
    } catch {
      // Read through the page below, which refuses on its own where it cannot.
    }
  }
  const handle = await page.evaluateHandle(
    () =>
      (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement,
  );
  try {
    const element = handle.asElement();
    if (element === null) return { tag: 'body' };
    const raw = await element.evaluate(READ_CONTROL);
    return focusedFacts(raw);
  } finally {
    await handle.dispose().catch(() => undefined);
  }
}

/** The focused control's facts from one raw read, or `null` where a boundary hides it. */
function focusedFacts(raw: RawControl): ActTarget | null {
  if (raw.tag === 'iframe' || raw.tag === 'frame' || raw.hasShadowRoot) return null;
  if (raw.tag === 'body' || raw.tag === 'html') return { tag: 'body' };
  return controlFacts(raw);
}

/** The same focused-element read, started through the debugger: the raw read, or `null` with nothing focused. */
const FOCUSED_RAW_EXPRESSION = `(() => {
  const element = document.activeElement;
  return element === null ? null : (${READ_CONTROL.toString()})(element);
})()`;

// ── Does this control actually hold the focus ─────────────────────────────

interface ActiveElement {
  readonly tagName?: string;
  readonly shadowRoot?: { readonly activeElement: ActiveElement | null } | null;
  readonly contentDocument?: { readonly activeElement: ActiveElement | null } | null;
}

/**
 * The in-page half of {@link holdsFocus}: is this element the page's **deep
 * active element**? The walk starts at the document's `activeElement` and
 * follows it down — into an open shadow root when the focused host has one,
 * and into a frame's document when the focused element is a frame, for a
 * same-origin frame answers `contentDocument` and the chain continues
 * there. One frame hop at most per step, and the element being asked about
 * lives in the frame this expression runs in, so the check never leaves the
 * frame it was asked in.
 *
 * A **closed** shadow root reports nothing to anyone outside it, so focus
 * inside one reads as "not this element" — the safe direction: the check
 * exists so a write lands where it was pointed, and a focus it cannot see
 * is a focus it does not vouch for.
 */
export const HOLDS_FOCUS = (element: unknown): boolean => {
  const scope = globalThis as unknown as {
    document: { activeElement: ActiveElement | null };
  };
  let active: ActiveElement | null = scope.document.activeElement;
  while (active !== null && active !== undefined) {
    if ((active as unknown) === element) return true;
    if (active.shadowRoot !== null && active.shadowRoot !== undefined) {
      active = active.shadowRoot.activeElement;
      continue;
    }
    const tag = (active.tagName ?? '').toLowerCase();
    if (tag === 'iframe' || tag === 'frame') {
      const inner = active.contentDocument;
      if (inner === null || inner === undefined) return false;
      active = inner.activeElement;
      continue;
    }
    return false;
  }
  return false;
};

/**
 * Whether one focused act's keys will really land on this control: ask the
 * page, after focusing it, whether it **is** the deep active element. A
 * disabled or otherwise unfocusable control never becomes the active
 * element, and the keys would go wherever focus actually sits — a password
 * box holding the cursor, or the page body and its site shortcuts.
 */
export async function holdsFocus(
  locator: Locator,
  ref?: string,
  line?: DebuggerLine,
): Promise<boolean> {
  if (line !== undefined && ref !== undefined) {
    try {
      const viaDebugger = await readElementViaDebugger(line, ref, HOLDS_FOCUS);
      if (viaDebugger.found) return viaDebugger.value;
    } catch {
      // Read through the page below.
    }
  }
  return await locator.evaluate(HOLDS_FOCUS);
}

// ── The page's secret fields ───────────────────────────────────────────────

/**
 * The page's own secret fields. **This token list mirrors `gate.fieldKind`'s**
 * — the field gate reads a control's own attributes, this scan reads the
 * page, and a token named in one and not the other is a page whose submit
 * passes the "any submit over a card page" rule while its expiry field sat
 * there unnamed. A test pins the mirror so it cannot drift quietly.
 *
 * `~=` matches a **whitespace-separated token**, because `autocomplete` is a
 * list (`billing cc-number`, `section-pay cc-csc`) and the gate reads it as
 * one; an exact-match selector would call those pages clean.
 */
export const SECRET_FIELD_SELECTOR =
  'input[type="password" i], input[autocomplete~="password" i], input[autocomplete~="current-password" i], ' +
  'input[autocomplete~="new-password" i], input[autocomplete~="one-time-code" i], ' +
  'input[autocomplete~="cc-number" i], input[autocomplete~="cc-exp" i], input[autocomplete~="cc-exp-month" i], ' +
  'input[autocomplete~="cc-exp-year" i], input[autocomplete~="cc-csc" i]';

interface ScanRoot {
  querySelector(selector: string): unknown;
  querySelectorAll(selector: string): ArrayLike<{
    tagName: string;
    shadowRoot?: ScanRoot | null;
    contentDocument?: ScanRoot | null;
  }>;
}

/**
 * Whether the page holds a secret field — through open shadow roots and
 * same-origin frames too. **A frame the scan cannot enter counts as holding
 * one**: a cross-origin frame is where a payment widget lives, and a page
 * that cannot rule a field out cannot be submitted through. A page that will
 * not answer at all counts the same way.
 */
export async function scanSecretField(page: Page, line?: DebuggerLine): Promise<boolean> {
  if (line !== undefined) {
    try {
      return await evaluateViaDebugger(line, scanForSecretField, SECRET_FIELD_SELECTOR);
    } catch {
      // Ask the page itself below; a page that answers neither counts as holding one.
    }
  }
  try {
    return await page.evaluate(scanForSecretField, SECRET_FIELD_SELECTOR);
  } catch {
    return true;
  }
}

/** The in-page scan: self-contained, so it runs the same through Playwright or the debugger. */
const scanForSecretField = (selector: string): boolean => {
  const found = (root: ScanRoot): boolean => {
    if (root.querySelector(selector) !== null) return true;
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      if (el === undefined) continue;
      if (el.shadowRoot !== null && el.shadowRoot !== undefined && found(el.shadowRoot)) {
        return true;
      }
      const kind = el.tagName.toLowerCase();
      if (kind === 'iframe' || kind === 'frame') {
        const inner = el.contentDocument;
        if (inner === null || inner === undefined) return true;
        if (found(inner)) return true;
      }
    }
    return false;
  };
  return found((globalThis as unknown as { document: ScanRoot }).document);
};
