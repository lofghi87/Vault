import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecryptedVideoCache } from '../lib/decrypted-video-cache.js';

test('cache reuses a decrypted blob only for the same owner, item and vault key', () => {
  const cache = createDecryptedVideoCache();
  const key = {};
  const blob = new Blob(['private video']);
  const context = { ownerId: 'owner-1', itemKey: 'b2:video-1:13', vaultKey: key };
  cache.remember({ ...context, blob });

  assert.equal(cache.get(context), blob);
  assert.equal(cache.get({ ...context, ownerId: 'owner-2' }), null);
  assert.equal(cache.get({ ...context, itemKey: 'b2:video-2:13' }), null);
  assert.equal(cache.get({ ...context, vaultKey: {} }), null);
  cache.clear();
  assert.equal(cache.get(context), null);
});

test('cache expires after its short in-memory lifetime', async () => {
  let clock = 100;
  const cache = createDecryptedVideoCache({ ttlMs: 50, now: () => clock });
  const key = {};
  const blob = new Blob(['video']);
  const context = { ownerId: 'owner-1', itemKey: 'video-1', vaultKey: key };
  cache.remember({ ...context, blob });

  assert.equal(cache.get(context), blob);
  clock += 51;
  assert.equal(cache.get(context), null);
  cache.clear();
});
