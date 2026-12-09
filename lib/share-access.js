import { createHash } from 'node:crypto';

export function isShareTokenValid(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
}
export function hashShareToken(token) {
  if (!isShareTokenValid(token)) throw new TypeError('Invalid share token');
  return createHash('sha256').update(token).digest('hex');
}
export function isShareActive(share, now = Date.now()) {
  if (!share || share.revoked_at) return false;
  if (share.expires_at == null) return true;
  const expiresAt = new Date(share.expires_at).getTime();
  return Number.isFinite(expiresAt) && expiresAt > now;
}
export function isOwnerUser(userId, ownerId) {
  return typeof ownerId === 'string' && ownerId.length > 0 && userId === ownerId;
}
