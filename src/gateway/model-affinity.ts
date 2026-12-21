/**
 * G3: learned `model -> owner` affinity.
 *
 * A synced catalog is normally shared by every interchangeable provider account, so
 * owner-first ordering must not be applied up front: that would pin every synced model to
 * the syncing provider and silently disable round-robin. Only a provider that answered 404
 * for a synced model proves the owner preference is needed, and only then is it learned.
 */

/**
 * G3: how long a learned affinity is trusted. Long enough that one rotation mismatch is
 * not re-paid for every request in a burst, short enough that a re-synced catalog (or a
 * model that moved to another provider) is re-learned quickly.
 */
export const MODEL_OWNER_AFFINITY_TTL_MS = 10 * 60 * 1000;
/** G3: hard cap on learned entries, so a long-running process cannot grow the map unbounded. */
export const MODEL_OWNER_AFFINITY_MAX_ENTRIES = 500;

interface ModelAffinityEntry {
  providerId: string;
  expiresAt: number;
}

const modelAffinity = new Map<string, ModelAffinityEntry>();
/** Explicit prompt-cache/session affinity, bounded independently of model ownership. */
const stickyAffinity = new Map<string, ModelAffinityEntry>();
export const STICKY_AFFINITY_TTL_MS = 5 * 60 * 1000;
export const STICKY_AFFINITY_MAX_ENTRIES = 1_000;

export function learnedStickyProvider(key: string, now = Date.now()): string | null {
  const entry = stickyAffinity.get(key);
  if (entry === undefined) return null;
  if (entry.expiresAt <= now) {
    stickyAffinity.delete(key);
    return null;
  }
  return entry.providerId;
}

export function rememberStickyProvider(key: string, providerId: string, now = Date.now()): void {
  stickyAffinity.delete(key);
  stickyAffinity.set(key, { providerId, expiresAt: now + STICKY_AFFINITY_TTL_MS });
  while (stickyAffinity.size > STICKY_AFFINITY_MAX_ENTRIES) {
    const oldest = stickyAffinity.keys().next();
    if (oldest.done === true) break;
    stickyAffinity.delete(oldest.value);
  }
}

/** Learned owner for `modelId`, or null when it was never learned or has expired. */
export function learnedModelOwner(modelId: string, now = Date.now()): string | null {
  const entry = modelAffinity.get(modelId);
  if (entry === undefined) return null;
  if (entry.expiresAt <= now) {
    modelAffinity.delete(modelId);
    return null;
  }
  return entry.providerId;
}

/**
 * Remembers the owner for `modelId` for one TTL. Expired entries are pruned on every
 * write and the map is capped, so neither a busy process nor an idle one keeps stale
 * state around.
 */
export function rememberModelOwner(modelId: string, providerId: string, now = Date.now()): void {
  for (const [key, entry] of modelAffinity) {
    if (entry.expiresAt <= now) modelAffinity.delete(key);
  }
  // Deleting before setting refreshes the insertion position, so the cap below evicts
  // the least recently learned entry rather than a warm one.
  modelAffinity.delete(modelId);
  modelAffinity.set(modelId, { providerId, expiresAt: now + MODEL_OWNER_AFFINITY_TTL_MS });
  while (modelAffinity.size > MODEL_OWNER_AFFINITY_MAX_ENTRIES) {
    const oldest = modelAffinity.keys().next();
    if (oldest.done === true) break;
    modelAffinity.delete(oldest.value);
  }
}

/** Test seam: drops every learned affinity entry. */
export function resetModelAffinity(): void {
  modelAffinity.clear();
  stickyAffinity.clear();
}

/** Test seam: tracked entry count after pruning whatever already expired. */
export function modelAffinitySize(now = Date.now()): number {
  for (const [key, entry] of modelAffinity) {
    if (entry.expiresAt <= now) modelAffinity.delete(key);
  }
  return modelAffinity.size;
}
