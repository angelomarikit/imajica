import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createSupabaseAuthStorage } from '@/utils/safeLocalStorage'

const viteEnv =
  typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env : undefined

function viteEnvVar(name: 'VITE_SUPABASE_URL' | 'VITE_SUPABASE_ANON_KEY'): string | undefined {
  const fromVite = viteEnv?.[name]
  if (typeof fromVite === 'string' && fromVite) return fromVite
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    const fromNode = proc?.env?.[name]
    return typeof fromNode === 'string' && fromNode ? fromNode : undefined
  } catch {
    return undefined
  }
}

const url = viteEnvVar('VITE_SUPABASE_URL')
const anonKey = viteEnvVar('VITE_SUPABASE_ANON_KEY')

export const isSupabaseConfigured = Boolean(
  url &&
    anonKey &&
    !url.includes('your-project') &&
    anonKey !== 'your-anon-key',
)

/**
 * Single browser client. Auth tokens persist in localStorage with a storage
 * adapter that frees form-cache keys if the device hits storage quota — so
 * booking / sales keep a valid JWT instead of a stale UI-only session.
 */
export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(url!, anonKey!, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        storage: createSupabaseAuthStorage(),
      },
    })
  : null
