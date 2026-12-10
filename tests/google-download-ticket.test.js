import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('base64');

const { createGoogleDownloadTicket, readGoogleDownloadTicket } = await import('../lib/google-drive.js');

const validPayload = () => ({
  userId: 'owner-user-id',
  accountId: 'google-account-id',
  folderId: 'vault-folder-id',
  fileId: 'encrypted-video-id',
  accessToken: 'google-access-token-never-returned-to-client',
  size: 2_500_000,
  expiresAt: Date.now() + 60_000,
});

test('Google range-download tickets encrypt and recover a single-file grant', () => {
  const payload = validPayload();
  const ticket = createGoogleDownloadTicket(payload);
  assert.equal(ticket.includes(payload.accessToken), false);
  assert.deepEqual(readGoogleDownloadTicket(ticket), { version: 1, ...payload });
});

test('Google range-download tickets reject tampering and expired grants', () => {
  const ticket = createGoogleDownloadTicket(validPayload());
  const changed = (ticket[0] === 'A' ? 'B' : 'A') + ticket.slice(1);
  assert.throws(() => readGoogleDownloadTicket(changed), /non valido o scaduto/);
  assert.throws(() => readGoogleDownloadTicket(createGoogleDownloadTicket({
    ...validPayload(),
    expiresAt: Date.now() - 1,
  })), /Dati del ticket/);
});

test('Google range-download tickets reject malformed identifiers', () => {
  assert.throws(() => createGoogleDownloadTicket({
    ...validPayload(),
    fileId: '../other-file',
  }), TypeError);
});
