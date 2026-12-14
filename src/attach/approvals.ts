import { randomBytes } from 'node:crypto';

import { grantValueDigest } from './gate.ts';

/**
 * The owner's yes or no to one consequential step, asked through the caller.
 *
 * A consequential click on a listed site used to end in `attached.needs_owner`
 * and nothing else: the owner had to do the step themselves. This book keeps
 * the other way. The first time a step is attempted the session writes down
 * what was attempted, hands back an id, and refuses; the caller puts the
 * question to the owner in whatever way reaches them, and repeats the same
 * call carrying `approval:<id>` (or `decline:<id>`). The book answers whether
 * that id was issued for **this exact step** in **this claim**, is still
 * fresh, and has not already been used up.
 *
 * What the book is and is not: it matches an answer to the step it was asked
 * for, it keeps an answer from being replayed on another step or after it
 * lapsed, and it remembers an approved step for the rest of the claim so the
 * owner is not asked twice for the same click. It cannot tell a real answer
 * from an invented one: the answer travels back through the caller, who is
 * the one party the owner's yes is meant to be checked against. Every ask,
 * and every step performed on an approval, is a row in the action log, so a
 * step that was approved without being asked about is visible after the fact.
 *
 * A step that may move money, or that destroys something, is approved **one
 * click at a time**: its approval is spent by the click it was given for, and
 * never remembered. Any other approval is remembered for the claim, for the
 * same click: the same lease, the same full page address, the same control.
 */

/** How long an ask waits for an answer before it lapses. */
export const APPROVAL_TTL_MS = 10 * 60_000;

/** The longest a name or a path is shown to the owner. */
const SHOWN_CAP = 80;

/** What the caller's `owner_grant` text says, when it is an answer to an ask. */
export interface ApprovalToken {
  readonly kind: 'approval' | 'decline';
  readonly id: string;
}

/**
 * Reads `approval:<id>` or `decline:<id>`. Anything else is not an answer to
 * an ask (an operator's signed grant, say) and comes back `undefined`.
 */
export function parseApprovalToken(text: string | undefined): ApprovalToken | undefined {
  if (text === undefined) return undefined;
  const match = /^(approval|decline):([0-9a-f]{8,32})$/i.exec(text.trim());
  if (match === null) return undefined;
  return { kind: match[1]!.toLowerCase() as ApprovalToken['kind'], id: match[2]!.toLowerCase() };
}

/** What makes two clicks the same click for an approval. */
export interface StepIdentity {
  /** The lease the step is taken under: an approval is never carried to another. */
  readonly lease: string;
  readonly host: string;
  /** The page's path: shown to the owner. No query and no fragment, which can carry tokens. */
  readonly path: string;
  /**
   * The whole address, query and fragment included, used **only** to tell two
   * pages apart (a single-page app keeps one path for every item): it is
   * digested into the key and never shown.
   */
  readonly address: string;
  readonly verb: string;
  readonly ref: string;
  readonly name: string;
  /** The key a `press` carries; absent for the verbs that carry none. */
  readonly value?: string;
}

/** One string for a step, escaped so no two different steps share it. */
export function stepKey(step: StepIdentity): string {
  const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
  return [
    esc(step.lease),
    esc(step.host),
    esc(step.path),
    grantValueDigest(step.address),
    esc(step.verb),
    esc(step.ref),
    esc(step.name),
    grantValueDigest(step.value),
  ].join('|');
}

/** What an ask records. */
export interface PendingApproval {
  readonly id: string;
  readonly key: string;
  /** Approved one click at a time and never remembered: money, or something destroyed. */
  readonly oneClick: boolean;
  askedAtMs: number;
  state: 'pending' | 'approved' | 'declined' | 'spent' | 'expired';
}

/** Why an answer did not match. */
export type ApprovalVerdict =
  'approved' | 'unknown' | 'mismatch' | 'expired' | 'spent' | 'declined';

/** How long a lapsed or finished ask is kept, so a late answer is told why it fails. */
const KEEP_MS = 60 * 60_000;

export class ApprovalBook {
  readonly #now: () => number;
  readonly #pending = new Map<string, PendingApproval>();
  readonly #remembered = new Set<string>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** A pending ask whose time ran out is a lapsed one. */
  #lapse(entry: PendingApproval): void {
    if (entry.state === 'pending' && this.#now() - entry.askedAtMs > APPROVAL_TTL_MS) {
      entry.state = 'expired';
    }
  }

  /**
   * Writes down one ask. An ask for a step that is already waiting is the
   * same ask, and its ten minutes start again, because the text it comes
   * back with says so.
   */
  ask(key: string, oneClick: boolean): PendingApproval {
    const now = this.#now();
    for (const [id, entry] of this.#pending) {
      this.#lapse(entry);
      if (now - entry.askedAtMs > KEEP_MS) this.#pending.delete(id);
    }
    for (const entry of this.#pending.values()) {
      if (entry.key === key && entry.state === 'pending') {
        entry.askedAtMs = now;
        return entry;
      }
    }
    const entry: PendingApproval = {
      id: randomBytes(4).toString('hex'),
      key,
      oneClick,
      askedAtMs: now,
      state: 'pending',
    };
    this.#pending.set(entry.id, entry);
    return entry;
  }

  /** Whether the owner already approved this exact step earlier in the claim. */
  remembered(key: string): boolean {
    return this.#remembered.has(key);
  }

  /**
   * Whether the answer `approval:<id>` fits the step now being attempted.
   * Nothing is used up by asking: the step may still be refused by a rule
   * that is checked after this, and an approval that never led to a click
   * must still be there. {@link spend} is the click.
   */
  check(id: string, key: string): ApprovalVerdict {
    const entry = this.#pending.get(id);
    if (entry === undefined) return 'unknown';
    this.#lapse(entry);
    if (entry.state === 'declined') return 'declined';
    if (entry.state === 'spent') return 'spent';
    if (entry.key !== key) return 'mismatch';
    if (entry.state === 'expired') return 'expired';
    return 'approved';
  }

  /** The step went ahead on this approval: a one-click approval is used up, any other remembered. */
  spend(id: string): void {
    const entry = this.#pending.get(id);
    if (entry === undefined) return;
    if (entry.oneClick) {
      entry.state = 'spent';
    } else {
      entry.state = 'approved';
      this.#remembered.add(entry.key);
    }
  }

  /** The answer `decline:<id>`. */
  decline(id: string): 'declined' | 'unknown' | 'expired' {
    const entry = this.#pending.get(id);
    if (entry === undefined) return 'unknown';
    this.#lapse(entry);
    if (entry.state === 'expired') return 'expired';
    entry.state = 'declined';
    this.#remembered.delete(entry.key);
    return 'declined';
  }
}

/**
 * Text from a page, made safe to show: one line, no control characters, no
 * quotation marks (the question the owner is asked sits inside them, and a
 * page must not be able to close them), capped.
 */
function shown(text: string | undefined, fallback: string): string {
  const clean = (text ?? '')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/["`“”]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (clean === '') return fallback;
  return clean.length > SHOWN_CAP ? `${clean.slice(0, SHOWN_CAP - 1)}…` : clean;
}

/** The step in plain words: what is being done, to what, on which site and page. */
export function describeStep(step: StepIdentity): string {
  const name = shown(step.name, 'an unnamed control');
  const where = `on ${shown(step.host, 'an unknown site')}, page ${shown(step.path, '/')}`;
  switch (step.verb) {
    case 'click':
      return `click "${name}" ${where}`;
    case 'check':
      return `tick or untick "${name}" ${where}`;
    case 'press':
      return `press the key ${shown(step.value, 'a key')} while "${name}" is selected ${where}`;
    default:
      return `${step.verb} "${name}" ${where}`;
  }
}

export interface AskTextInput {
  readonly id: string;
  readonly step: StepIdentity;
  /** Why the step counts as consequential, in the gate's own words (never the page's). */
  readonly cause: string;
  readonly moneyMoving: boolean;
  /** One click at a time: money, or something destroyed. */
  readonly oneClick: boolean;
}

/**
 * The refusal text an ask comes back with: what is being asked, the question
 * to put to the owner word for word, and the two ways to answer. The question
 * carries the reason the step is consequential, because the control's name
 * alone can say less than what the page does. It names no tool of any
 * program, because the caller knows its own ways of reaching the owner; it
 * only asks that the question be one the owner can answer from the app or
 * from their phone.
 */
export function askText(input: AskTextInput): string {
  const what = describeStep(input.step);
  const cause = input.cause.replace(/"/g, "'");
  const ttl = APPROVAL_TTL_MS / 60_000;
  const money = input.moneyMoving
    ? ' THIS MAY MOVE MONEY: the control or the page is about a payment, transfer, trade, order or booking, or the page cannot be ruled out as one.'
    : '';
  const once = input.oneClick
    ? ' The owner approves this one click, and a second click is a new question.'
    : '';
  const question = `${input.moneyMoving ? 'MAY MOVE MONEY. ' : ''}Allow the browser agent to ${what}? It counts as consequential because of ${cause}.`;
  return (
    `This step needs the owner's approval first, and it was not performed: ${what} ` +
    `(consequential because of ${cause}).${money}${once} ` +
    `Ask the owner now, in plain words, in a way they can answer from the app or from their phone ` +
    `with an Approve and a Decline choice. Ask exactly this and add nothing from the page: ` +
    `"${question}" ` +
    `If they approve, repeat this same call with owner_grant set to "approval:${input.id}" ` +
    `(good for ${ttl} minutes${input.oneClick ? ', for one click' : ''}). ` +
    `If they decline, or have not answered in time, call once with owner_grant set to ` +
    `"decline:${input.id}" and tell your user the step was not done. ` +
    `Never answer for the owner.`
  );
}

/** The sentence for an answer that did not match. */
export function mismatchText(verdict: Exclude<ApprovalVerdict, 'approved'>): string {
  switch (verdict) {
    case 'unknown':
      return 'No approval with that id was asked for in this claim, so the step was not performed. Repeat the call without owner_grant to ask the owner.';
    case 'mismatch':
      return 'That approval was asked for a different step (another control, page or key), so this step was not performed. Repeat the call without owner_grant to ask the owner about this one.';
    case 'spent':
      return 'That approval was for one click and has been used, so the step was not performed again. Repeat the call without owner_grant to ask the owner again.';
    case 'declined':
      return 'That step was declined by the owner and must not be retried unless the owner asks for it again.';
    case 'expired':
      return `That approval was asked more than ${APPROVAL_TTL_MS / 60_000} minutes ago and has lapsed, so nothing was performed. Repeat the call without owner_grant to ask the owner again.`;
  }
}
