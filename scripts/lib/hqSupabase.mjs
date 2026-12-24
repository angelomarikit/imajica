/**
 * Shared REST client for one-off import / verify scripts.
 * Signs in as an HQ account so RLS treats the script like the HQ Admin UI.
 *
 * Env: IMAJICA_IMPORT_EMAIL (default imajica-admin@gmail.com), IMAJICA_IMPORT_PASSWORD (required)
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function loadEnvFile() {
  const envPath = path.join(ROOT, '.env')
  const out = {}
  if (!fs.existsSync(envPath)) return out
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (!m) continue
    let v = m[2] ?? ''
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1)
    }
    out[m[1]] = v
  }
  return out
}

export async function connectHq() {
  const env = { ...loadEnvFile(), ...process.env }
  const url = String(env.VITE_SUPABASE_URL || '').replace(/\/$/, '')
  const key = String(env.VITE_SUPABASE_ANON_KEY || '')
  if (!url || !key) throw new Error('Missing VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY in .env')
  const email = env.IMAJICA_IMPORT_EMAIL || 'imajica-admin@gmail.com'
  const password = env.IMAJICA_IMPORT_PASSWORD || ''
  if (!password) throw new Error('Set IMAJICA_IMPORT_PASSWORD before running this script.')

  const loginRes = await fetch(`${url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  const login = await loginRes.json()
  if (!login.access_token) throw new Error('HQ sign-in failed')

  const headers = {
    apikey: key,
    Authorization: `Bearer ${login.access_token}`,
    'Content-Type': 'application/json',
  }

  async function request(method, pathAndQuery, body, extraHeaders = {}) {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${url}/rest/v1/${pathAndQuery}`, {
        method,
        headers: { ...headers, ...extraHeaders },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      if (res.ok) return text ? JSON.parse(text) : null
      // Retry transient gateway / timeout errors a few times.
      if ((res.status >= 500 || res.status === 429) && attempt < 3) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)))
        continue
      }
      throw new Error(`${method} ${pathAndQuery.split('?')[0]} → ${res.status}: ${text.slice(0, 400)}`)
    }
  }

  /** GET every row for a PostgREST query (offset pagination). */
  async function selectAll(table, query, pageSize = 1000) {
    const out = []
    for (let offset = 0; ; offset += pageSize) {
      const sep = query ? '&' : ''
      const page = await request('GET', `${table}?${query}${sep}offset=${offset}&limit=${pageSize}`)
      out.push(...page)
      if (page.length < pageSize) break
    }
    return out
  }

  /** Upsert rows on the given conflict columns, in batches. */
  async function upsert(table, rows, onConflict, batchSize = 200) {
    for (let i = 0; i < rows.length; i += batchSize) {
      await request('POST', `${table}?on_conflict=${onConflict}`, rows.slice(i, i + batchSize), {
        Prefer: 'resolution=merge-duplicates,return=minimal',
      })
    }
  }

  async function rpc(name, args) {
    return request('POST', `rpc/${name}`, args)
  }

  return { url, request, selectAll, upsert, rpc }
}
