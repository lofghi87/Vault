import test from 'node:test';
import assert from 'node:assert/strict';
import { decryptVideo, decryptVideoFromRange, encryptVideo, isVlt2Header } from '../lib/video-crypto.js';

async function makeKey() {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

function bytesEqual(left, right) {
  assert.deepEqual(Array.from(left), Array.from(right));
}

test('VLT2 encrypts and decrypts files in authenticated chunks', async () => {
  const key = await makeKey();
  const original = Uint8Array.from({ length: 170_123 }, (_, index) => (index * 37) % 256);
  const encrypted = await encryptVideo(new Blob([original]), key, { chunkSize: 64 * 1024 });
  const header = new Uint8Array(await encrypted.slice(0, 32).arrayBuffer());
  assert.equal(isVlt2Header(header), true);
  assert.equal(encrypted.size, 32 + original.length + 3 * 28);
  const decrypted = await decryptVideo(encrypted, key, 'video/mp4');
  bytesEqual(new Uint8Array(await decrypted.arrayBuffer()), original);
  assert.equal(decrypted.type, 'video/mp4');
});

test('VLT2 can be decrypted through exact byte ranges without loading the complete ciphertext', async () => {
  const key = await makeKey();
  const original = Uint8Array.from({ length: 145_000 }, (_, index) => (index * 11) % 251);
  const encrypted = await encryptVideo(new Blob([original]), key, { chunkSize: 64 * 1024 });
  const calls = [];
  const readRange = async (start, end) => {
    calls.push([start, end]);
    return new Uint8Array(await encrypted.slice(start, end + 1).arrayBuffer());
  };
  const decrypted = await decryptVideoFromRange(encrypted.size, key, 'video/webm', readRange);
  bytesEqual(new Uint8Array(await decrypted.arrayBuffer()), original);
  assert.equal(decrypted.type, 'video/webm');
  assert.equal(calls.length, 4); // Header plus three independent authenticated chunks.
  assert.deepEqual(calls[0], [0, 31]);
});

test('VLT2 rejects modified ciphertext and modified headers', async () => {
  const key = await makeKey();
  const encrypted = await encryptVideo(new Blob([new Uint8Array(90_000).fill(42)]), key, { chunkSize: 64 * 1024 });
  const bytes = new Uint8Array(await encrypted.arrayBuffer());
  bytes[bytes.length - 1] ^= 1;
  await assert.rejects(() => decryptVideo(new Blob([bytes]), key), { name: 'OperationError' });

  const alteredHeader = new Uint8Array(await encrypted.arrayBuffer());
  alteredHeader[31] ^= 1;
  await assert.rejects(() => decryptVideo(new Blob([alteredHeader]), key));
});

test('VLT2 detects reordered chunk records through authenticated chunk indexes', async () => {
  const key = await makeKey();
  const encrypted = await encryptVideo(new Blob([new Uint8Array(140_000).fill(9)]), key, { chunkSize: 64 * 1024 });
  const header = encrypted.slice(0, 32);
  const recordSize = 64 * 1024 + 28;
  const first = encrypted.slice(32, 32 + recordSize);
  const second = encrypted.slice(32 + recordSize, 32 + 2 * recordSize);
  const third = encrypted.slice(32 + 2 * recordSize);
  const reordered = new Blob([header, second, first, third]);
  await assert.rejects(() => decryptVideo(reordered, key), { name: 'OperationError' });
});

test('VLT2 rejects incomplete byte ranges', async () => {
  const key = await makeKey();
  const encrypted = await encryptVideo(new Blob([new Uint8Array(100_000).fill(3)]), key, { chunkSize: 64 * 1024 });
  await assert.rejects(() => decryptVideoFromRange(encrypted.size, key, 'video/mp4', async (start, end) => {
    return new Uint8Array(await encrypted.slice(start, end).arrayBuffer());
  }));
});

test('legacy VLT1 files remain readable', async () => {
  const key = await makeKey();
  const original = new TextEncoder().encode('video legacy VLT1 payload');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encryptedPayload = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, original);
  const legacy = new Blob([new Uint8Array([86, 76, 84, 49]), iv, encryptedPayload]);
  const decrypted = await decryptVideo(legacy, key, 'video/quicktime');
  bytesEqual(new Uint8Array(await decrypted.arrayBuffer()), original);
  assert.equal(decrypted.type, 'video/quicktime');
});

test('VLT2 assigns distinct random nonces to files and encrypted records', async () => {
  const key = await makeKey();
  const original = new Uint8Array(150_000).fill(17);
  const first = await encryptVideo(new Blob([original]), key, { chunkSize: 64 * 1024 });
  const second = await encryptVideo(new Blob([original]), key, { chunkSize: 64 * 1024 });
  const firstBytes = new Uint8Array(await first.arrayBuffer());
  const secondBytes = new Uint8Array(await second.arrayBuffer());
  assert.notDeepEqual(Array.from(firstBytes.slice(20, 32)), Array.from(secondBytes.slice(20, 32)));
  const nonces = [];
  const chunkSize = 64 * 1024;
  const count = 3;
  for (let index = 0; index < count; index++) {
    const start = 32 + index * (chunkSize + 28);
    nonces.push(Array.from(firstBytes.slice(start, start + 12)).join(','));
  }
  assert.equal(new Set(nonces).size, nonces.length);
});

test('VLT2 rejects chunks transplanted from another file encrypted with the same key', async () => {
  const key = await makeKey();
  const original = new Uint8Array(100_000).fill(25);
  const first = await encryptVideo(new Blob([original]), key, { chunkSize: 64 * 1024 });
  const second = await encryptVideo(new Blob([original]), key, { chunkSize: 64 * 1024 });
  const header = first.slice(0, 32);
  const secondFirstChunk = second.slice(32, 32 + 64 * 1024 + 28);
  const firstRemaining = first.slice(32 + 64 * 1024 + 28);
  await assert.rejects(
    () => decryptVideo(new Blob([header, secondFirstChunk, firstRemaining]), key),
    { name: 'OperationError' }
  );
});
