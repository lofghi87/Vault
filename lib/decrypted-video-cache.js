const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;

export function createDecryptedVideoCache({ ttlMs = DEFAULT_CACHE_TTL_MS, now = () => Date.now() } = {}) {
  let entry = null;
  let timer = null;

  function clear() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    entry = null;
  }

  function remember({ ownerId, itemKey, vaultKey, blob }) {
    clear();
    if (!ownerId || !itemKey || !vaultKey || !blob || typeof blob.size !== 'number') return;
    const next = {
      ownerId,
      itemKey,
      vaultKey,
      blob,
      expiresAt: now() + Math.max(1, Number(ttlMs) || DEFAULT_CACHE_TTL_MS),
    };
    entry = next;
    timer = setTimeout(() => {
      if (entry === next) clear();
    }, Math.max(1, Number(ttlMs) || DEFAULT_CACHE_TTL_MS));
    timer?.unref?.();
  }

  function get({ ownerId, itemKey, vaultKey }) {
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      clear();
      return null;
    }
    if (entry.ownerId !== ownerId || entry.itemKey !== itemKey || entry.vaultKey !== vaultKey) {
      return null;
    }
    return entry.blob;
  }

  return { remember, get, clear };
}
