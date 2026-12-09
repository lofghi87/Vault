import test from 'node:test';
import assert from 'node:assert/strict';
import { hashShareToken, isOwnerUser, isShareActive, isShareTokenValid } from '../lib/share-access.js';
const token = Buffer.alloc(32, 7).toString('base64url');

test('accepts a 256-bit base64url share token and hashes it', () => {
  assert.equal(isShareTokenValid(token), true);
  assert.match(hashShareToken(token), /^[a-f0-9]{64}$/);
});
test('rejects malformed or undersized share tokens', () => {
  assert.equal(isShareTokenValid('short'), false);
  assert.throws(() => hashShareToken('short'), TypeError);
});
test('permanent shares remain active until revoked', () => {
  assert.equal(isShareActive({ expires_at: null, revoked_at: null }), true);
  assert.equal(isShareActive({ expires_at: null, revoked_at: '2026-12-09T00:00:00Z' }), false);
});
test('temporary shares are active only before their expiry', () => {
  const share = { expires_at: '2026-12-09T12:00:00.000Z', revoked_at: null };
  assert.equal(isShareActive(share, Date.parse('2026-12-09T11:59:59.000Z')), true);
  assert.equal(isShareActive(share, Date.parse('2026-12-09T12:00:00.000Z')), false);
});
test('owner authorization fails closed without an owner id', () => {
  assert.equal(isOwnerUser('owner', 'owner'), true);
  assert.equal(isOwnerUser('other', 'owner'), false);
  assert.equal(isOwnerUser('owner', ''), false);
});
