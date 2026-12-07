/** Shared across browser tabs — reduces duplicate Supabase load when many clinic tabs are open. */

const PREFIX = 'imajica:db-throttle:'

export function shouldThrottleSupabaseOp(key: string, ttlMs: number): boolean {
  try {
    const at = Number(localStorage.getItem(PREFIX + key) || 0)
    return Number.isFinite(at) && Date.now() - at < ttlMs
  } catch {
    return false
  }
}

export function markSupabaseOp(key: string): void {
  try {
    localStorage.setItem(PREFIX + key, String(Date.now()))
  } catch {
    /* private mode / quota */
  }
}

export function clearSupabaseOpThrottle(key: string): void {
  try {
    localStorage.removeItem(PREFIX + key)
  } catch {
    /* private mode */
  }
}

/** Drop COH cross-tab throttle keys for a clinic (after expenses / drawer changes). */
export function clearCohThrottleForBranch(branchId: string): void {
  try {
    const needle = `${PREFIX}coh:${branchId}:`
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k?.startsWith(needle)) keys.push(k)
    }
    for (const k of keys) localStorage.removeItem(k)
  } catch {
    /* private mode */
  }
}