import test from 'node:test';
import assert from 'node:assert/strict';
import { createVaultKeyCheck, verifyVaultKeyCheck, vaultKeyCheckPath } from '../lib/vault-key-check.js';

async function makeKey() {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

test('Vault key verifier accepts the matching key and user', async () => {
  const key = await makeKey();
  const userId = 'user-123';
  const verifier = await createVaultKeyCheck(key, userId);
  assert.equal(await verifyVaultKeyCheck(verifier, key, userId), true);
});

test('Vault key verifier rejects a different key or user', async () => {
  const key = await makeKey();
  const otherKey = await makeKey();
  const verifier = await createVaultKeyCheck(key, 'user-123');
  assert.equal(await verifyVaultKeyCheck(verifier, otherKey, 'user-123'), false);
  assert.equal(await verifyVaultKeyCheck(verifier, key, 'user-456'), false);
});

test('Vault key verifier rejects malformed and tampered values', async () => {
  const key = await makeKey();
  const verifier = await createVaultKeyCheck(key, 'user-123');
  const bytes = Uint8Array.from(atob(verifier), character => character.charCodeAt(0));
  bytes[0] ^= 1;
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  assert.equal(await verifyVaultKeyCheck(btoa(binary), key, 'user-123'), false);
  assert.equal(await verifyVaultKeyCheck('not-base64!', key, 'user-123'), false);
  assert.equal(await verifyVaultKeyCheck('', key, 'user-123'), false);
});

test('Vault key verifier storage path is namespaced to the account', () => {
  assert.equal(vaultKeyCheckPath('user-123'), 'user-123/_vault/key-check.v1');
});
