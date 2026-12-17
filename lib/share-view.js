export function getShareCountdown(expiresAt, now = Date.now()) {
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') {
    return { permanent: true, expired: false, secondsRemaining: null, label: null };
  }

  const expiryTime = typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt);
  if (!Number.isFinite(expiryTime)) {
    return { permanent: false, expired: true, secondsRemaining: 0, label: '00:00:00' };
  }

  const millisecondsRemaining = Math.max(0, expiryTime - now);
  const secondsRemaining = Math.ceil(millisecondsRemaining / 1000);
  const hours = Math.floor(secondsRemaining / 3600);
  const minutes = Math.floor((secondsRemaining % 3600) / 60);
  const seconds = secondsRemaining % 60;
  const label = [hours, minutes, seconds]
    .map(value => String(value).padStart(2, '0'))
    .join(':');

  return {
    permanent: false,
    expired: expiryTime <= now,
    secondsRemaining,
    label,
  };
}
