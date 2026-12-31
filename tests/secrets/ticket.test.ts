import assert from 'node:assert/strict';
import { createCipheriv, createHmac } from 'node:crypto';
import test from 'node:test';

import { openTicket, spendTicket, type UsedTickets } from '../../src/secrets/ticket.ts';

// The shared test vector: the sealing side holds the same values.
const VECTOR = {
  grantSecret: 'test-grant-secret-0123456789abcdefghijklmnop',
  leaseKey: 'test-lease-key-0123456789abcdefghijklmnopqr',
  now: 1800000010,
  nonceHex: '000102030405060708090a0b',
  plain:
    // external-ref-ok-next-line: reserved example domain, fixed by the shared ticket vector
    '{"id":"00112233445566778899aabbccddeeff","iat":1800000000,"origins":["https://shop.example","https://www.shop.example"],"label":"shop.example","username":"dummy@example.com","password":"dummy-Pässword \\"1\\"\\\\2"}',
  ticket:
    'v1.AAECAwQFBgcICQoL.s48N5ZPiQlCqUO4_XhpyQS4iYs3V0QJ_qqbznlaIINgchIi55yWTQrUqIKiufGkb60ZXPq3-15GAoE4SimIBVhi75LWknIKcqNITpqA5Z2D_lxv9m0yPboD3Vr6aMsolqYIJfac6Zf1dSQFJxHurAhsGa7IY4jET6XLIW-YES29nIlz08ZtU-6Y8FF_Utx3p8NNYkbRjyO6kw3UOlifuKOsnu_2CMrYLGIILI_SFPoOXhioHXiQp6O678j8xNo5yPO7HjcOuNt7kkAF6OsJWnSwJQMilRhdXg-3uS53yTCAsW6S7',
};

const open = (
  over: Partial<{ ticket: string; grantSecret: string; leaseKey: string; now: number }> = {},
) =>
  openTicket(over.ticket ?? VECTOR.ticket, {
    grantSecret: over.grantSecret ?? VECTOR.grantSecret,
    leaseKey: over.leaseKey ?? VECTOR.leaseKey,
    nowSeconds: over.now ?? VECTOR.now,
  });

function seal(plain: string): string {
  const key = createHmac('sha256', VECTOR.grantSecret).update('saved-login ticket v1').digest();
  const nonce = Buffer.from(VECTOR.nonceHex, 'hex');
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from('saved-login|v1|' + VECTOR.leaseKey));
  const sealed = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return 'v1.' + nonce.toString('base64url') + '.' + sealed.toString('base64url');
}

test('the shared vector opens, and sealing the plain text gives the same ticket', () => {
  assert.equal(seal(VECTOR.plain), VECTOR.ticket);
  const opened = open();
  assert.ok(opened.ok);
  assert.deepEqual(opened.login, JSON.parse(VECTOR.plain));
});

test('a ticket is refused unless it is whole, fresh and for this lease', () => {
  const altered = VECTOR.ticket.slice(0, -2) + (VECTOR.ticket.endsWith('AA') ? 'BB' : 'AA');
  const plain = JSON.parse(VECTOR.plain) as Record<string, unknown>;
  const rows: [string, Parameters<typeof open>[0]][] = [
    ['no ticket', { ticket: '' }],
    ['not a ticket', { ticket: 'v2.abc.def' }],
    ['altered', { ticket: altered }],
    ['another lease', { leaseKey: 'some-other-lease' }],
    ['another secret', { grantSecret: 'another-secret-another-secret' }],
    ['expired', { now: 1_800_000_061 }],
    ['from the future', { now: 1_799_999_994 }],
    [
      'an http origin',
      { ticket: seal(JSON.stringify({ ...plain, origins: ['http://example.com'] })) },
    ],
    [
      'an origin with a path',
      { ticket: seal(JSON.stringify({ ...plain, origins: ['https://example.com/x'] })) },
    ],
    ['no password', { ticket: seal(JSON.stringify({ ...plain, password: '' })) }],
  ];
  for (const [what, over] of rows) {
    const opened = open(over);
    assert.equal(opened.ok, false, what);
    assert.doesNotMatch((opened as { reason: string }).reason, /dummy/u, what);
  }
  assert.ok(open({ now: 1_799_999_995 }).ok);
  assert.ok(open({ now: 1_800_000_060 }).ok);
  assert.ok(
    open({ ticket: seal(JSON.stringify({ ...plain, origins: ['http://127.0.0.1:8080'] })) }).ok,
  );
});

test('a ticket is spent once', () => {
  const opened = open();
  assert.ok(opened.ok);
  const used: UsedTickets = new Map();
  assert.equal(spendTicket(used, opened.login, VECTOR.now), true);
  assert.equal(spendTicket(used, opened.login, VECTOR.now + 1), false);
});
