/**
 * Opening a saved-login ticket (`SCHEMA.md` §3.8b): the one form a password
 * takes on its way to the saved-login step.
 *
 * `v1.<nonce>.<sealed>`, both base64url without padding: a 12-byte nonce, and
 * the AES-256-GCM ciphertext followed by its 16-byte tag. The key is derived
 * from the owner-grant secret, which the process that seals a ticket shares
 * with this service; the associated data names the lease, so a ticket opens
 * for that lease and no other.
 *
 * **A reason never quotes anything from the ticket.** Opening either yields
 * the whole login or one fixed sentence.
 */
import { createDecipheriv, createHmac } from 'node:crypto';

/** A ticket is accepted from this long before its issue instant (clock skew)... */
export const TICKET_EARLY_SECONDS = 5;
/** ...until this long after it. */
export const TICKET_LIFE_SECONDS = 60;

const KEY_LABEL = 'saved-login ticket v1';
const AAD_PREFIX = 'saved-login|v1|';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const TICKET_MAX_CHARS = 16_384;
const SHAPE = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/u;

/** What a ticket holds. */
export interface SavedLogin {
  readonly id: string;
  readonly iat: number;
  readonly origins: readonly string[];
  readonly label: string;
  readonly username: string;
  readonly password: string;
}

export type TicketOpening =
  | { readonly ok: true; readonly login: SavedLogin }
  | { readonly ok: false; readonly reason: string };

/** The ticket ids this process has accepted, each with the instant it lapses. */
export type UsedTickets = Map<string, number>;

/**
 * Whether an origin may receive a password: written exactly as an origin,
 * and https — or http on this machine's own loopback.
 */
export function isAllowedLoginOrigin(origin: unknown): origin is string {
  if (typeof origin !== 'string') return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin) return false;
  if (url.protocol === 'https:') return true;
  return (
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')
  );
}

const refused = (reason: string): TicketOpening => ({ ok: false, reason });

const boundedText = (value: unknown, most: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= most;

/**
 * Open a ticket for one lease, at one instant. Does not spend it: see
 * {@link spendTicket}.
 */
export function openTicket(
  ticket: unknown,
  context: {
    readonly grantSecret: string | undefined;
    readonly leaseKey: string;
    readonly nowSeconds: number;
  },
): TicketOpening {
  if (context.grantSecret === undefined || context.grantSecret === '') {
    return refused('this service was started without the key saved-login tickets are sealed with');
  }
  if (typeof ticket !== 'string' || ticket.length > TICKET_MAX_CHARS) {
    return refused('the ticket is not a saved-login ticket');
  }
  const shape = SHAPE.exec(ticket);
  if (shape === null) return refused('the ticket is not a saved-login ticket');
  const nonce = Buffer.from(shape[1] ?? '', 'base64url');
  const sealed = Buffer.from(shape[2] ?? '', 'base64url');
  if (nonce.length !== NONCE_BYTES || sealed.length <= TAG_BYTES) {
    return refused('the ticket is not a saved-login ticket');
  }

  let parsed: unknown;
  try {
    const key = createHmac('sha256', Buffer.from(context.grantSecret, 'utf8'))
      .update(KEY_LABEL)
      .digest();
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(`${AAD_PREFIX}${context.leaseKey}`, 'utf8'));
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    const plain = Buffer.concat([
      decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)),
      decipher.final(),
    ]);
    parsed = JSON.parse(plain.toString('utf8'));
  } catch {
    return refused(
      'the ticket does not open for this lease: it is altered, or was made for another',
    );
  }

  const body = (parsed ?? {}) as Record<string, unknown>;
  const { id, iat, origins, label, username, password } = body;
  if (
    typeof id !== 'string' ||
    !/^[0-9a-f]{32}$/u.test(id) ||
    typeof iat !== 'number' ||
    !Number.isSafeInteger(iat) ||
    !Array.isArray(origins) ||
    origins.length === 0 ||
    !origins.every(isAllowedLoginOrigin) ||
    !boundedText(label, 128) ||
    !boundedText(username, 512) ||
    !boundedText(password, 1024)
  ) {
    return refused('the ticket opens but does not hold a well-formed login');
  }
  if (
    context.nowSeconds < iat - TICKET_EARLY_SECONDS ||
    context.nowSeconds > iat + TICKET_LIFE_SECONDS
  ) {
    return refused('the ticket has expired: a new one is needed');
  }
  return { ok: true, login: { id, iat, origins, label, username, password } };
}

/** Spend an opened ticket. False when it has been spent before. */
export function spendTicket(used: UsedTickets, login: SavedLogin, nowSeconds: number): boolean {
  for (const [id, lapses] of used) {
    if (lapses < nowSeconds) used.delete(id);
  }
  if (used.has(login.id)) return false;
  used.set(login.id, login.iat + TICKET_LIFE_SECONDS);
  return true;
}
