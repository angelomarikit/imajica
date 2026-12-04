/**
 * localStorage helpers that never let non-auth data (forms, caches) wipe the
 * Supabase JWT. Tablets hit QuotaExceededError after saving many signatures;
 * that used to leave the UI “signed in” while Place Order / Add Patient failed
 * with “Session expired” (often reported from busy clinics like Lipa).
 */

const RECLAIM_KEYS = [
  'imajica_generated_forms',
  'imajica_generated_forms_deleted',
] as const

/** Heavy clinic caches — trim/remove under quota so auth + saves keep working on every branch/franchise/OM desk. */
const HEAVY_CACHE_KEYS = [
  'imajica_clients',
  'imajica_sales',
  'imajica_remote_live_sales',
  'imajica_appointments',
  'imajica_analytics_sales',
  'imajica_expenses',
  'imajica_cash_drawer_migrated_v1',
  'imajica_catalog_services',
  'imajica_catalog_packages',
  'imajica_catalog_products',
  'imajica_catalog_price_overrides',
  'imajica_catalog_services_deleted',
  'imajica_catalog_packages_deleted',
  'imajica_catalog_products_deleted',
] as const

/** Never reclaim these — JWT + signed-in profile must survive. */
const AUTH_KEEP_PREFIXES = ['sb-', 'imajica_auth_'] as const

function reclaimOtherImajicaCaches(keepKey?: string) {
  try {
    const toRemove: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || key === keepKey) continue
      if (!key.startsWith('imajica_')) continue
      if (AUTH_KEEP_PREFIXES.some((p) => key.startsWith(p))) continue
      if (
        key.startsWith('imajica_cash_confirm_') ||
        key.startsWith('imajica_cash_deduct_')
      ) {
        continue // handled by reclaimCashMirrorKeys
      }
      toRemove.push(key)
    }
    for (const key of toRemove) {
      try {
        localStorage.removeItem(key)
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

function isQuotaError(err: unknown): boolean {
  return (
    err instanceof DOMException &&
    (err.name === 'QuotaExceededError' ||
      err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      err.code === 22)
  )
}

function reclaimNonAuthSpace() {
  for (const key of RECLAIM_KEYS) {
    try {
      localStorage.removeItem(key)
    } catch {
      /* ignore */
    }
  }
}

function reclaimHeavyCaches(keepKey?: string) {
  for (const key of HEAVY_CACHE_KEYS) {
    if (keepKey && key === keepKey) continue
    try {
      localStorage.removeItem(key)
    } catch {
      /* ignore */
    }
  }
}

/** Drop cash confirm/deduct mirrors (large on busy clinic PCs) — DB remains source of truth. */
function reclaimCashMirrorKeys() {
  try {
    const toRemove: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key) continue
      if (
        key.startsWith('imajica_cash_confirm_') ||
        key.startsWith('imajica_cash_deduct_')
      ) {
        toRemove.push(key)
      }
    }
    for (const key of toRemove) {
      try {
        localStorage.removeItem(key)
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * Free browser storage so Supabase can write the JWT again (PC Chrome + Android + iOS).
 * Call before login persist and before session refresh retries.
 */
export function reclaimClinicStorageForAuth(): void {
  reclaimNonAuthSpace()
  reclaimHeavyCaches()
  reclaimCashMirrorKeys()
}

/** Last-resort reclaim when even auth token writes fail after heavy-cache trim. */
export function reclaimAggressivelyForAuthWrite(keepKey?: string): void {
  reclaimClinicStorageForAuth()
  reclaimOtherImajicaCaches(keepKey)
}

/** Remove broken sb-*-auth-token entries so a fresh sign-in can stick. */
export function clearSupabaseAuthStorageKeys(): void {
  try {
    const toRemove: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key) continue
      if (key.startsWith('sb-') && key.includes('auth-token')) {
        toRemove.push(key)
      }
    }
    for (const key of toRemove) {
      try {
        localStorage.removeItem(key)
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * Write localStorage without letting QuotaExceeded wipe clinic tablets.
 * Returns false if the write still could not be completed after reclaim.
 */
export function safeLocalSetItem(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value)
    return true
  } catch (err) {
    if (!isQuotaError(err)) {
      // Incognito / strict privacy settings can throw SecurityError on localStorage writes.
      console.warn('[storage] write blocked for', key, err)
      return false
    }
    reclaimNonAuthSpace()
    try {
      localStorage.setItem(key, value)
      return true
    } catch (err2) {
      if (!isQuotaError(err2)) return false
      reclaimHeavyCaches(key)
      reclaimCashMirrorKeys()
      try {
        localStorage.setItem(key, value)
        return true
      } catch (err3) {
        if (!isQuotaError(err3)) return false
        reclaimOtherImajicaCaches(key)
        try {
          localStorage.setItem(key, value)
          return true
        } catch (err4) {
          if (!isQuotaError(err4)) return false
          console.warn('[storage] quota still exceeded for', key)
          return false
        }
      }
    }
  }
}

export function safeLocalGetItem(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function safeLocalRemoveItem(key: string): void {
  try {
    localStorage.removeItem(key)
  } catch {
    /* ignore */
  }
}

const memoryAuthFallback = new Map<string, string>()
const normalizedExpiryByToken = new Map<string, number>()

function decodeJwtTimes(token: string): { iat: number; exp: number } | null {
  try {
    const parts = token.split('.')
    if (parts.length < 2) return null
    const b64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/')
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    const json = atob(padded)
    const payload = JSON.parse(json) as { iat?: unknown; exp?: unknown }
    const iat = typeof payload.iat === 'number' ? payload.iat : null
    const exp = typeof payload.exp === 'number' ? payload.exp : null
    if (!iat || !exp || exp <= iat) return null
    return { iat, exp }
  } catch {
    return null
  }
}

/**
 * Clinic PCs with a wrong Windows clock or wrong timezone (ahead or behind real UTC)
 * break @supabase/auth-js internally because GoTrueClient compares `session.expires_at`
 * (server UTC) against `Date.now()` (local PC clock):
 *   - Clock AHEAD: GoTrue thinks brand-new JWTs are already expired -> refresh storm -> 429 / session null.
 *   - Clock BEHIND: GoTrue thinks JWTs have +24h left -> never auto-refreshes -> sends expired JWT.
 * Re-anchor `expires_at` to the local clock using the JWT's real lifetime (`exp - iat`)
 * whenever clock skew exceeds 3 minutes.
 */
function normalizeAuthSessionClockSkew(key: string, raw: string): string {
  if (!key.startsWith('sb-') || !key.includes('auth-token')) return raw
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const token = typeof parsed?.access_token === 'string' ? parsed.access_token : ''
    if (!token) return raw

    const times = decodeJwtTimes(token)
    if (!times) return raw

    const ttl = times.exp - times.iat // typically 3600s
    const nowSec = Math.floor(Date.now() / 1000)
    const cached = normalizedExpiryByToken.get(token)
    if (cached) {
      if (parsed.expires_at === cached) return raw
      return JSON.stringify({ ...parsed, expires_at: cached })
    }

    // If local clock is ahead (token looks nearly/already expired right when saved)
    // OR behind (token looks valid for longer than its real TTL + 3 min):
    const rawRemaining = times.exp - nowSec
    const clockSkewed = rawRemaining < 180 || rawRemaining > ttl + 180
    if (!clockSkewed) return raw

    const adjustedExpiresAt = nowSec + Math.max(300, ttl - 60)
    normalizedExpiryByToken.set(token, adjustedExpiresAt)
    // Keep map tiny
    if (normalizedExpiryByToken.size > 10) {
      const firstKey = normalizedExpiryByToken.keys().next().value
      if (firstKey) normalizedExpiryByToken.delete(firstKey)
    }
    return JSON.stringify({ ...parsed, expires_at: adjustedExpiresAt })
  } catch {
    return raw
  }
}

function localStorageUsable(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage != null
  } catch {
    return false
  }
}

/** Storage adapter for @supabase/supabase-js — protects auth tokens under quota pressure & clock skew. */
export function createSupabaseAuthStorage(): {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
} {
  if (!localStorageUsable()) {
    return {
      getItem: (key) => memoryAuthFallback.get(key) ?? null,
      setItem: (key, value) => {
        const normalized = normalizeAuthSessionClockSkew(key, value)
        memoryAuthFallback.set(key, normalized)
      },
      removeItem: (key) => {
        memoryAuthFallback.delete(key)
      },
    }
  }
  return {
    getItem: (key) => {
      const stored = safeLocalGetItem(key)
      if (stored !== null) return stored
      return memoryAuthFallback.get(key) ?? null
    },
    setItem: (key, value) => {
      const normalized = normalizeAuthSessionClockSkew(key, value)
      // Always keep an in-memory copy so Incognito / blocked storage / full quota
      // can never wipe an active JWT mid-session.
      memoryAuthFallback.set(key, normalized)
      const ok = safeLocalSetItem(key, normalized)
      if (!ok) {
        // Last resort: wipe clinic caches again and try once more for auth only
        reclaimAggressivelyForAuthWrite(key)
        const retry = safeLocalSetItem(key, normalized)
        if (!retry) {
          console.warn('[storage] auth token write still failed for', key, '(using in-memory fallback)')
        }
      }
    },
    removeItem: (key) => {
      memoryAuthFallback.delete(key)
      safeLocalRemoveItem(key)
    },
  }
}
