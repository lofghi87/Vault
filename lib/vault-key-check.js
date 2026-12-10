function bytesToBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function deriveVerifierKey(vaultKey, userId) {
  if (!userId || typeof userId !== 'string') throw new TypeError('Invalid Vault user id.');
  const rawVaultKey = await crypto.subtle.exportKey('raw', vaultKey);
  const keyMaterial = await crypto.subtle.importKey('raw', rawVaultKey, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: new TextEncoder().encode('VAULT-KEY-CHECK-SALT-v1:' + userId),
    info: new TextEncoder().encode('Vault unlock verifier HMAC key v1'),
  }, keyMaterial, {
    name: 'HMAC',
    hash: 'SHA-256',
    length: 256,
  }, false, ['sign', 'verify']);
}

function verifierMessage(userId) {
  return new TextEncoder().encode('VAULT_KEY_CHECK_V1:' + userId);
}

export function vaultKeyCheckPath(userId) {
  if (!userId || typeof userId !== 'string') throw new TypeError('Invalid Vault user id.');
  return userId + '/_vault/key-check.v1';
}

export async function createVaultKeyCheck(vaultKey, userId) {
  const verifierKey = await deriveVerifierKey(vaultKey, userId);
  const signature = await crypto.subtle.sign('HMAC', verifierKey, verifierMessage(userId));
  return bytesToBase64(new Uint8Array(signature));
}

export async function verifyVaultKeyCheck(value, vaultKey, userId) {
  try {
    if (typeof value !== 'string' || !value || !userId || typeof userId !== 'string') return false;
    const signature = base64ToBytes(value);
    if (signature.length !== 32) return false;
    const verifierKey = await deriveVerifierKey(vaultKey, userId);
    return await crypto.subtle.verify('HMAC', verifierKey, signature, verifierMessage(userId));
  } catch {
    return false;
  }
}
