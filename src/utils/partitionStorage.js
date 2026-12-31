/**
 * Storage Utility (Clean, Unpartitioned)
 * 
 * Standard storage helper without any artificial partition prefixes.
 * Supports sessionStorage and localStorage gracefully.
 */

export function getPartitionId() {
  return 'default';
}

export function setPartitionId(_id) {
  // No-op: Partitions completely disabled per user requirement
}

export function getPartitionItem(key) {
  if (typeof window === 'undefined') return null;
  const storageKey = key.startsWith('nexus_') ? key : `nexus_${key}`;

  try {
    const sessionVal = sessionStorage.getItem(storageKey);
    if (sessionVal !== null) return sessionVal;
  } catch {}

  try {
    const localVal = localStorage.getItem(storageKey);
    if (localVal !== null) return localVal;
  } catch {}

  return null;
}

export function setPartitionItem(key, value) {
  if (typeof window === 'undefined') return;
  const storageKey = key.startsWith('nexus_') ? key : `nexus_${key}`;

  try {
    sessionStorage.setItem(storageKey, String(value));
  } catch {}

  try {
    localStorage.setItem(storageKey, String(value));
  } catch {}
}

export function removePartitionItem(key) {
  if (typeof window === 'undefined') return;
  const storageKey = key.startsWith('nexus_') ? key : `nexus_${key}`;

  try {
    sessionStorage.removeItem(storageKey);
  } catch {}

  try {
    localStorage.removeItem(storageKey);
  } catch {}
}
