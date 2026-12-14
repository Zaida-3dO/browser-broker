import assert from 'node:assert/strict';
import test from 'node:test';

import {
  APPROVAL_TTL_MS,
  ApprovalBook,
  askText,
  describeStep,
  mismatchText,
  parseApprovalToken,
  stepKey,
  type StepIdentity,
} from '../../src/attach/approvals.ts';

const STEP: StepIdentity = {
  host: 'example.com',
  path: '/pay/new',
  verb: 'click',
  ref: 'e12',
  name: 'Pay now',
};

test('the answers a caller can give are read exactly, and anything else is not an answer', () => {
  assert.deepEqual(parseApprovalToken('approval:0123abcd'), { kind: 'approval', id: '0123abcd' });
  assert.deepEqual(parseApprovalToken(' DECLINE:0123ABCD '), { kind: 'decline', id: '0123abcd' });
  for (const text of [
    undefined,
    '',
    'approval:',
    'approval:xyz',
    'approve:0123abcd',
    'approval:0123abcd extra',
    '1700000000.c2lnbmF0dXJl',
  ]) {
    assert.equal(parseApprovalToken(text), undefined, String(text));
  }
});

test('an approval answers the exact step it was asked for, once for money and for the claim otherwise', () => {
  let clock = 1_000;
  const book = new ApprovalBook(() => clock);
  const key = stepKey(STEP);

  // Asking twice about the same step is one ask.
  const first = book.ask(key, false);
  assert.equal(book.ask(key, false).id, first.id);
  assert.equal(book.remembered(key), false);

  // A step that differs in any part is a different step.
  for (const other of [
    { ...STEP, host: 'example.net' },
    { ...STEP, path: '/pay/old' },
    { ...STEP, verb: 'check' },
    { ...STEP, ref: 'e13' },
    { ...STEP, name: 'Pay later' },
    { ...STEP, value: 'Enter' },
  ]) {
    assert.equal(book.approve(first.id, stepKey(other)), 'mismatch', JSON.stringify(other));
  }
  assert.equal(book.approve('00000000', key), 'unknown');

  // Approved, and remembered: the same click is not asked about again, and the id can be repeated.
  assert.equal(book.approve(first.id, key), 'approved');
  assert.equal(book.remembered(key), true);
  assert.equal(book.approve(first.id, key), 'approved');

  // A step that may move money is spent by the click and never remembered.
  const money = book.ask(stepKey({ ...STEP, name: 'Send' }), true);
  const moneyKey = stepKey({ ...STEP, name: 'Send' });
  assert.equal(book.approve(money.id, moneyKey), 'approved');
  assert.equal(book.remembered(moneyKey), false);
  assert.equal(book.approve(money.id, moneyKey), 'spent');
  const again = book.ask(moneyKey, true);
  assert.notEqual(again.id, money.id, 'a second click is a new question');

  // Lapsed: after the window the answer is refused, and the same ask is made afresh.
  const late = book.ask(stepKey({ ...STEP, name: 'Later' }), false);
  clock += APPROVAL_TTL_MS + 1;
  assert.equal(book.approve(late.id, stepKey({ ...STEP, name: 'Later' })), 'expired');
  assert.equal(book.decline(late.id), 'unknown');
});

test('a decline ends the ask: nothing approves it afterwards, and a new ask is a new id', () => {
  const book = new ApprovalBook();
  const key = stepKey(STEP);
  const ask = book.ask(key, false);
  assert.equal(book.decline(ask.id), 'declined');
  assert.equal(book.approve(ask.id, key), 'declined');
  assert.equal(book.remembered(key), false);
  assert.notEqual(book.ask(key, false).id, ask.id);
  assert.equal(book.decline('ffffffff'), 'unknown');

  // A decline also takes back an approval already remembered for the step.
  const second = book.ask(key, false);
  assert.equal(book.approve(second.id, key), 'approved');
  assert.equal(book.decline(second.id), 'declined');
  assert.equal(book.remembered(key), false);
});

test('what the owner is shown names the step, the site and the page, and never anything typed or in a query', () => {
  const text = askText({
    id: 'abcd0123',
    step: STEP,
    cause: 'the word "pay" in its name',
    moneyMoving: true,
  });
  assert.match(text, /click "Pay now" on example\.com, page \/pay\/new/);
  assert.match(text, /MAY MOVE MONEY/);
  assert.match(text, /one click/);
  assert.match(text, /owner_grant set to "approval:abcd0123"/);
  assert.match(text, /"decline:abcd0123"/);

  const plain = askText({ id: 'abcd0123', step: STEP, cause: 'x', moneyMoving: false });
  assert.doesNotMatch(plain, /MONEY/);

  // A page's own text is shown on one line, without control characters, and capped.
  const hostile = describeStep({ ...STEP, name: `Pay\u0007\n${'x'.repeat(500)}` });
  assert.ok(!/\p{Cc}/u.test(hostile));
  assert.ok(hostile.length < 200);
  assert.match(
    describeStep({ ...STEP, verb: 'press', value: 'Enter', name: '' }),
    /press the key Enter .* "an unnamed control"/,
  );

  for (const verdict of ['unknown', 'mismatch', 'spent', 'declined', 'expired'] as const) {
    assert.ok(mismatchText(verdict).length > 20, verdict);
  }
});
