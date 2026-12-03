import { isSupabaseConfigured, supabase } from '@/lib/supabase'
import { toUserMessage } from '@/utils/userFacingError'
import {
  clearSupabaseAuthStorageKeys,
  reclaimClinicStorageForAuth,
} from '@/utils/safeLocalStorage'

const RETRY_HINT =
  'Refresh this page once, sign in again if asked, then retry Add Patient / Place Order.'

/** Single-flight lock + cooldown so concurrent callers never race refreshSession(). */
let inflightRefresh: Promise<string | null> | null = null
let lastRefreshAttemptAt = 0
const REFRESH_COOLDOWN_MS = 15_000

async function refreshSessionSingleFlight(force = false): Promise<string | null> {
  const client = supabase
  if (!isSupabaseConfigured || !client) return null
  if (inflightRefresh) return inflightRefresh

  const now = Date.now()
  if (!force && now - lastRefreshAttemptAt < REFRESH_COOLDOWN_MS) {
    const { data } = await client.auth.getSession()
    return data.session?.access_token ?? null
  }
  lastRefreshAttemptAt = now

  inflightRefresh = (async () => {
    try {
      const { data } = await client.auth.refreshSession()
      if (data.session?.access_token) return data.session.access_token
    } catch {
      /* fall through to getSession */
    }
    try {
      const { data } = await client.auth.getSession()
      return data.session?.access_token ?? null
    } catch {
      return null
    }
  })().finally(() => {
    inflightRefresh = null
  })

  return inflightRefresh
}

/**
 * Check if the server actually accepts the given JWT (immune to wrong PC clocks /
 * Windows timezone misconfigurations where Date.now() is ahead of expires_at).
 */
async function isAccessTokenAcceptedByServer(accessToken: string): Promise<boolean> {
  const client = supabase
  if (!isSupabaseConfigured || !client || !accessToken) return false
  try {
    const { data, error } = await client.auth.getUser(accessToken)
    return !error && Boolean(data.user)
  } catch {
    return false
  }
}

/**
 * Ensure a real Supabase Auth JWT is present before RLS / RPC calls.
 * The UI can still show a profile from `imajica_auth_user` while the JWT is
 * missing (expired refresh, or localStorage quota wiped the sb-*-auth-token).
 * Busy clinics (e.g. Lipa) hit this often when Add Patient / Place Order runs.
 */
export async function requireSupabaseSession(): Promise<void> {
  const client = supabase
  if (!isSupabaseConfigured || !client) return

  const { data: first } = await client.auth.getSession()
  const existingToken = first.session?.access_token ?? null

  if (existingToken) {
    const expiresAt = first.session?.expires_at
    const looksExpiring = Boolean(expiresAt && expiresAt * 1000 - Date.now() < 120_000)
    if (!looksExpiring) return

    // Local clock says token is near/past expiry. Try one deduplicated refresh.
    const refreshedToken = await refreshSessionSingleFlight(false)
    if (refreshedToken) return

    // If refresh failed (e.g. PC clock is ahead of real UTC or transient 429),
    // verify the existing JWT directly with Supabase before failing the user.
    if (await isAccessTokenAcceptedByServer(existingToken)) return
  }

  // No usable token yet — reclaim space and try one forced refresh.
  reclaimClinicStorageForAuth()
  const recovered = await refreshSessionSingleFlight(true)
  if (recovered) return

  const { data: again } = await client.auth.getSession()
  if (again.session?.access_token) {
    if (await isAccessTokenAcceptedByServer(again.session.access_token)) return
  }

  throw new Error(`Session expired. ${RETRY_HINT}`)
}

/**
 * Quiet keepalive for long-open clinic/franchise/OM desks (PC Chrome + tablets).
 * Returns false only when no access token remains — callers must not hard-logout on false alone.
 */
export async function softRefreshSupabaseSession(): Promise<boolean> {
  const client = supabase
  if (!isSupabaseConfigured || !client) return false
  try {
    const { data } = await client.auth.getSession()
    if (!data.session) {
      reclaimClinicStorageForAuth()
      const token = await refreshSessionSingleFlight(false)
      if (token) return true
      const { data: again } = await client.auth.getSession()
      return Boolean(again.session?.access_token)
    }
    const accessBefore = data.session.access_token
    const expiresAt = data.session.expires_at
    if (expiresAt && expiresAt * 1000 - Date.now() < 10 * 60_000) {
      const token = await refreshSessionSingleFlight(false)
      if (token) return true
      // Refresh skipped/failed (cooldown, clock skew, or transient network) — keep existing session.
      const { data: still } = await client.auth.getSession()
      return Boolean(still.session?.access_token || accessBefore)
    }
    return true
  } catch {
    try {
      const { data } = await client.auth.getSession()
      return Boolean(data.session?.access_token)
    } catch {
      return false
    }
  }
}

/**
 * After password sign-in: free space and confirm the JWT actually persisted.
 * Prevents “looks signed in” UI without a usable token (common on Lipa tablets).
 */
export async function ensureSessionPersistedAfterLogin(tokens?: {
  access_token: string
  refresh_token: string
}): Promise<void> {
  const client = supabase
  if (!isSupabaseConfigured || !client) return

  reclaimClinicStorageForAuth()

  // signInWithPassword already persists the session. Avoid calling setSession()
  // redundantly — on PCs with a fast clock, setSession() immediately triggers
  // an unnecessary refresh_token rotation right after login.
  const { data: current } = await client.auth.getSession()
  if (current.session?.access_token) {
    return
  }

  const access = tokens?.access_token
  const refresh = tokens?.refresh_token

  if (!access || !refresh) {
    throw new Error(`Could not finish sign-in. ${RETRY_HINT}`)
  }

  const { error } = await client.auth.setSession({
    access_token: access,
    refresh_token: refresh,
  })
  if (error) {
    reclaimClinicStorageForAuth()
    clearSupabaseAuthStorageKeys()
    const retry = await client.auth.setSession({
      access_token: access,
      refresh_token: refresh,
    })
    if (retry.error) throw new Error(`Could not finish sign-in. ${RETRY_HINT}`)
  }

  const { data: check } = await client.auth.getSession()
  if (!check.session?.access_token) {
    throw new Error(`Could not finish sign-in. ${RETRY_HINT}`)
  }
}

export function mapBookingAuthError(message: string): string {
  if (/failed to fetch dynamically imported module|loading chunk|importing a module script failed/i.test(message)) {
    return 'App updated on the server. Refresh this page once, sign in again if asked, then place the order.'
  }
  if (/failed to fetch|networkerror|network request failed|load failed/i.test(message)) {
    return 'Network error while saving. Check internet, refresh once, then retry Place Order.'
  }
  if (/session expired|could not finish sign-in/i.test(message)) {
    return message.includes('Refresh this page')
      ? message
      : `Session expired. ${RETRY_HINT}`
  }
  if (/not signed in/i.test(message)) {
    return `Not signed in. ${RETRY_HINT}`
  }
  return toUserMessage(message)
}
