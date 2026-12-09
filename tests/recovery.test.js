import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createRecoveryBackup, restoreRecoveryBackup } from '../src/recovery.js';

globalThis.crypto = webcrypto;
globalThis.btoa = value => Buffer.from(value, 'binary').toString('base64');
globalThis.atob = value => Buffer.from(value, 'base64').toString('binary');

async function makeVaultKey() {
  const raw = webcrypto.getRandomValues(new Uint8Array(32));
  return webcrypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
}

test('recovery backup restores the exact AES key', async () => {
  const key = await makeVaultKey();
  const backup = await createRecoveryBackup(key, 'owner-123');
  const restored = await restoreRecoveryBackup(backup.fileContent, backup.recoveryCode, 'owner-123');
  assert.deepEqual(
    Buffer.from(await webcrypto.subtle.exportKey('raw', restored)),
    Buffer.from(await webcrypto.subtle.exportKey('raw', key))
  );
  assert.match(backup.fileName, /^vault-recovery-\\d{4}-\\d{2}-\\d{2}\\.json$/);
});

test('wrong recovery code is rejected', async () => {
  const backup = await createRecoveryBackup(await makeVaultKey(), 'owner-123');
  const wrongCode = 'A'.repeat(43);
  await assert.rejects(
    restoreRecoveryBackup(backup.fileContent, wrongCode, 'owner-123'),
    /Codice di recupero errato/
  );
});

test('recovery backup is bound to the owner account', async () => {
  const backup = await createRecoveryBackup(await makeVaultKey(), 'owner-123');
  await assert.rejects(
    restoreRecoveryBackup(backup.fileContent, backup.recoveryCode, 'another-user'),
    /non è compatibile/
  );
});

test('tampered recovery payload is rejected', async () => {
  const backup = await createRecoveryBackup(await makeVaultKey(), 'owner-123');
  const payload = JSON.parse(backup.fileContent);
  payload.encryptedKey = payload.encryptedKey.slice(0, -1) + (payload.encryptedKey.endsWith('A') ? 'B' : 'A');
  await assert.rejects(
    restoreRecoveryBackup(JSON.stringify(payload), backup.recoveryCode, 'owner-123'),
    /Codice di recupero errato|danneggiato/
  );
});
