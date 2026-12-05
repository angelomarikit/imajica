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