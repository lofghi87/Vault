import test from 'node:test';
import assert from 'node:assert/strict';
import { getShareCountdown } from '../lib/share-view.js';

test('permanent shares have no countdown', () => {
  assert.deepEqual(getShareCountdown(null, 0), {
    permanent: true,
    expired: false,
    secondsRemaining: null,
    label: null,
  });
});

test('temporary share countdown is formatted as hours, minutes and seconds', () => {
  const expiry = Date.parse('2026-12-17T12:00:00.000Z');
  assert.equal(getShareCountdown('2026-12-17T12:00:00.000Z', expiry - 3_661_000).label, '01:01:01');
});

test('countdown rounds up so the display does not expire early', () => {
  const expiry = 10_000;
  const countdown = getShareCountdown(expiry, 9_001);
  assert.equal(countdown.label, '00:00:01');
  assert.equal(countdown.expired, false);
});

test('expired and malformed dates fail closed', () => {
  assert.equal(getShareCountdown(9_000, 10_000).expired, true);
  assert.equal(getShareCountdown('not-a-date', 0).expired, true);
});
