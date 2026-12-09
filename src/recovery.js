const FORMAT = 'vault-recovery';
const VERSION = 1;
const ITERATIONS = 310000;
const encoder = new TextEncoder();

function bytesToBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('File di recupero non valido.');
  }
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function deriveWrappingKey(codeBytes, salt) {
  const material = await crypto.subtle.importKey('raw', codeBytes, 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function createRecoveryBackup(vaultKey, userId) {
  if (!vaultKey || !userId) throw new Error('Cassaforte non sbloccata.');
  const rawKey = new Uint8Array(await crypto.subtle.exportKey('raw', vaultKey));
  if (rawKey.length !== 32) throw new Error('Chiave Vault non valida.');
  const codeBytes = crypto.getRandomValues(new Uint8Array(32));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrappingKey = await deriveWrappingKey(codeBytes, salt);
  const encryptedKey = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(FORMAT + ':' + VERSION + ':' + userId) },
    wrappingKey,
    rawKey
  );
  const payload = {
    format: FORMAT,
    version: VERSION,
    userId,
    kdf: 'PBKDF2-SHA-256',
    iterations: ITERATIONS,
    cipher: 'AES-256-GCM',
    salt: bytesToBase64Url(salt),
    iv: bytesToBase64Url(iv),
    encryptedKey: bytesToBase64Url(new Uint8Array(encryptedKey)),
  };
  return {
    recoveryCode: bytesToBase64Url(codeBytes),
    fileName: 'vault-recovery-' + new Date().toISOString().slice(0, 10) + '.json',
    fileContent: JSON.stringify(payload, null, 2),
  };
}

export async function restoreRecoveryBackup(fileContent, recoveryCode, expectedUserId) {
  if (typeof fileContent !== 'string' || fileContent.length > 10000) {
    throw new Error('File di recupero non valido o troppo grande.');
  }
  let payload;
  try { payload = JSON.parse(fileContent); }
  catch { throw new Error('Il file di recupero non è un JSON valido.'); }
  if (!payload || payload.format !== FORMAT || payload.version !== VERSION ||
      payload.userId !== expectedUserId || payload.kdf !== 'PBKDF2-SHA-256' ||
      payload.iterations !== ITERATIONS || payload.cipher !== 'AES-256-GCM') {
    throw new Error('Il file non è compatibile con questo account Vault.');
  }
  const codeBytes = base64UrlToBytes(String(recoveryCode || '').trim());
  if (codeBytes.length !== 32) throw new Error('Il codice di recupero deve essere completo.');
  const salt = base64UrlToBytes(payload.salt);
  const iv = base64UrlToBytes(payload.iv);
  const encryptedKey = base64UrlToBytes(payload.encryptedKey);
  if (salt.length !== 16 || iv.length !== 12 || encryptedKey.length !== 48) {
    throw new Error('Il file di recupero è incompleto o danneggiato.');
  }
  const wrappingKey = await deriveWrappingKey(codeBytes, salt);
  let rawKey;
  try {
    rawKey = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(FORMAT + ':' + VERSION + ':' + expectedUserId) },
      wrappingKey,
      encryptedKey
    );
  } catch {
    throw new Error('Codice di recupero errato oppure file modificato.');
  }
  return crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
}
