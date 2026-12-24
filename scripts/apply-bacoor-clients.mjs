/**
 * Import customers_bacoor.xlsx Customers sheet → Bacoor, Cavite (FR02).
 * Merge-safe: fill blank profile fields only; do not insert duplicates.
 *
 * Usage:
 *   node scripts/apply-bacoor-clients.mjs [path-to-xlsx] [--dry-run]
 *
 * Auth: signs in as HQ. Set IMAJICA_IMPORT_EMAIL / IMAJICA_IMPORT_PASSWORD,
 * or pass them in the environment for this run.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import XLSX from 'xlsx'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const BACOOR = '22222222-2222-2222-2222-222222222206'
const DEFAULT_XLSX = 'C:/Users/Angelo/Desktop/customers_bacoor _for_upload.xlsx'

function loadEnv() {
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

function isBlank(v) {
  if (v == null) return true
  const s = String(v).trim()
  return !s || s === '-' || s.toLowerCase() === 'n/a'
}
function asText(v) {
  return isBlank(v) ? '' : String(v).trim()
}
/** Normalize PH mobiles: +6309… / 09… / 9… → 10-digit key starting with 9 */
function phoneKey(v) {
  let digits = String(v ?? '').replace(/\D/g, '')
  if (!digits) return ''
  if (digits.startsWith('630') && digits.length >= 12) digits = `63${digits.slice(3)}`
  if (digits.startsWith('0') && digits.length >= 11) digits = digits.slice(1)
  if (digits.startsWith('63') && digits.length >= 12) digits = digits.slice(2)
  if (digits.length >= 10 && digits.startsWith('9')) return digits.slice(0, 10)
  if (digits.length >= 10) {
    const last10 = digits.slice(-10)
    if (last10.startsWith('9')) return last10
  }
  return digits
}
function phoneE164(v) {
  const key = phoneKey(v)
  if (!key) return ''
  if (key.length === 10 && key.startsWith('9')) return `+63${key}`
  return key.startsWith('63') ? `+${key}` : `+${key}`
}
function emailKey(v) {
  const s = asText(v).toLowerCase()
  if (!s || s.endsWith('@imajica.local')) return ''
  return s
}
function nameKey(v) {
  return asText(v)
    .toLowerCase()
    .replace(/\./g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, '')
}
function genderOf(v) {
  const s = asText(v).toLowerCase()
  if (s === 'female' || s === 'f') return 'female'
  if (s === 'male' || s === 'm') return 'male'
  return ''
}
function numOrNull(v) {
  if (isBlank(v)) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
function parseBirth(v) {
  const s = asText(v)
  if (!s) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) return ''
  const y = d.getFullYear()
  if (y < 1900 || y > 2100) return ''
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function dbPhoneKey(v) {
  const digits = String(v ?? '').replace(/\D/g, '')
  if (digits.length < 10) return ''
  return digits.slice(-10)
}

function dbNameKey(v) {
  return String(v ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
}

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const xlsxArg = args.find((a) => a !== '--dry-run')

const env = loadEnv()
const url = (env.VITE_SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '')
const key = env.VITE_SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || ''
if (!url || !key) {
  console.error('Missing VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY in .env')
  process.exit(1)
}

const xlsxPath = xlsxArg || DEFAULT_XLSX
if (!fs.existsSync(xlsxPath)) {
  console.error('File not found:', xlsxPath)
  process.exit(1)
}

const importEmail =
  process.env.IMAJICA_IMPORT_EMAIL || env.IMAJICA_IMPORT_EMAIL || 'imajica-admin@gmail.com'
const importPassword = process.env.IMAJICA_IMPORT_PASSWORD || env.IMAJICA_IMPORT_PASSWORD || ''
if (!importPassword) {
  console.error('Set IMAJICA_IMPORT_PASSWORD before running this import.')
  process.exit(1)
}

const loginRes = await fetch(`${url}/auth/v1/token?grant_type=password`, {
  method: 'POST',
  headers: { apikey: key, 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: importEmail, password: importPassword }),
})
const loginJson = await loginRes.json()
const accessToken = loginJson.access_token
if (!accessToken) {
  console.error('HQ sign-in failed')
  process.exit(1)
}

const authHeaders = {
  apikey: key,
  Authorization: `Bearer ${accessToken}`,
  'Content-Type': 'application/json',
}

const wb = XLSX.readFile(xlsxPath)
const sheet = wb.Sheets.Customers || wb.Sheets.Patients || wb.Sheets[wb.SheetNames[0]]
const raw = XLSX.utils.sheet_to_json(sheet, { defval: null })

const seenRow = new Set()
const rows = []
let skippedInFile = 0

for (const r of raw) {
  const fullName = asText(r.full_name ?? r.fullName)
  if (!fullName) continue
  const phone = phoneE164(r.contact_number ?? r.phone)
  const email = emailKey(r.email)
  const nk = nameKey(fullName)
  const pk = phoneKey(phone || r.contact_number || r.phone)
  // Shared household phones are real. Skip only an exact repeat of the same name + phone.
  const rowKey = `${nk}|${pk}`
  if (nk && seenRow.has(rowKey)) {
    skippedInFile += 1
    continue
  }
  if (nk) seenRow.add(rowKey)

  const birth = parseBirth(r.birthdate)
  const legacyId = asText(r.patient_id)
  rows.push({
    id: randomUUID(),
    full_name: fullName,
    phone: phone || null,
    email: email || null,
    gender: genderOf(r.gender) || null,
    birthdate: birth || null,
    address: asText(r.complete_address ?? r.address) || null,
    preferred_branch_id: BACOOR,
    admin_notes: legacyId ? `Legacy patient_id: ${legacyId}` : null,
    total_spent: numOrNull(r.total_spent),
    total_visits: numOrNull(r.total_visits),
    phone_key: pk || null,
    email_key: email || null,
    name_key: nk || null,
  })
}

console.log(
  JSON.stringify({
    file: xlsxPath,
    dryRun,
    sourceRows: raw.length,
    prepared: rows.length,
    skippedInFile,
    withPhone: rows.filter((r) => r.phone_key).length,
    birthParsed: rows.filter((r) => r.birthdate).length,
  }),
)

async function loadAllClients() {
  const all = []
  for (let from = 0; from < 20000; from += 1000) {
    const res = await fetch(
      `${url}/rest/v1/clients?select=id,full_name,phone,email,date_of_birth,gender,address,preferred_branch_id&offset=${from}&limit=1000`,
      { headers: authHeaders },
    )
    const page = await res.json()
    if (!Array.isArray(page)) {
      throw new Error(`Could not load clients: ${JSON.stringify(page).slice(0, 300)}`)
    }
    all.push(...page)
    if (page.length < 1000) break
  }
  return all
}

function simulateMatch(row, clients) {
  const bacoorNameHits = clients.filter(
    (c) => c.preferred_branch_id === BACOOR && dbNameKey(c.full_name) === dbNameKey(row.full_name),
  )
  if (bacoorNameHits.length === 1) return { match: bacoorNameHits[0], by: 'bacoor-name' }
  if (bacoorNameHits.length > 1) {
    const phoneHit = row.phone_key
      ? bacoorNameHits.find((c) => dbPhoneKey(c.phone) === row.phone_key || phoneKey(c.phone) === row.phone_key)
      : null
    if (phoneHit) return { match: phoneHit, by: 'bacoor-name-phone' }
    return { match: null, by: 'ambiguous-name' }
  }
  if (row.phone_key && row.phone_key.length >= 10) {
    const hit = clients.find(
      (c) =>
        (dbPhoneKey(c.phone) === row.phone_key || phoneKey(c.phone) === row.phone_key) &&
        dbNameKey(c.full_name) === dbNameKey(row.full_name),
    )
    if (hit) return { match: hit, by: 'phone-and-name' }
  }
  if (row.email_key) {
    const hit = clients.find(
      (c) =>
        String(c.email || '').toLowerCase() === row.email_key &&
        dbNameKey(c.full_name) === dbNameKey(row.full_name),
    )
    if (hit) return { match: hit, by: 'email-and-name' }
  }
  return { match: null, by: 'none' }
}

function blankPatch(match, row) {
  const patch = {}
  if (!match.phone && row.phone) patch.phone = row.phone
  if (!match.email && row.email) patch.email = row.email
  if (!match.date_of_birth && row.birthdate) patch.date_of_birth = row.birthdate
  if (!match.address && row.address) patch.address = row.address
  if ((!match.gender || match.gender === 'prefer_not_to_say') && row.gender) patch.gender = row.gender
  if (!match.preferred_branch_id) patch.preferred_branch_id = BACOOR
  return patch
}

const clients = await loadAllClients()
const summary = {
  existingClients: clients.length,
  bacoorClients: clients.filter((c) => c.preferred_branch_id === BACOOR).length,
  wouldUpdate: 0,
  wouldInsert: 0,
  wouldSkip: 0,
  unchanged: 0,
  fillPhone: 0,
  fillEmail: 0,
  fillDob: 0,
  fillAddress: 0,
  fillGender: 0,
  fills: [],
  inserts: [],
  skips: [],
}

const updates = []
const inserts = []
for (const row of rows) {
  const { match, by } = simulateMatch(row, clients)
  if (by === 'ambiguous-name') {
    summary.wouldSkip += 1
    if (summary.skips.length < 10) summary.skips.push(row.full_name)
    continue
  }
  if (!match) {
    summary.wouldInsert += 1
    inserts.push(row)
    if (summary.inserts.length < 10) summary.inserts.push(row.full_name)
    continue
  }
  const patch = blankPatch(match, row)
  if (Object.keys(patch).length === 0) {
    summary.unchanged += 1
    continue
  }
  summary.wouldUpdate += 1
  if (patch.phone) summary.fillPhone += 1
  if (patch.email) summary.fillEmail += 1
  if (patch.date_of_birth) summary.fillDob += 1
  if (patch.address) summary.fillAddress += 1
  if (patch.gender) summary.fillGender += 1
  if (summary.fills.length < 12) summary.fills.push({ name: row.full_name, patch })
  updates.push({ id: match.id, name: row.full_name, patch })
}

console.log(JSON.stringify(summary, null, 2))
if (dryRun) process.exit(0)

let updated = 0
let inserted = 0
const errors = []

for (const item of updates) {
  const res = await fetch(`${url}/rest/v1/clients?id=eq.${item.id}`, {
    method: 'PATCH',
    headers: { ...authHeaders, Prefer: 'return=minimal' },
    body: JSON.stringify(item.patch),
  })
  if (!res.ok) {
    errors.push({ name: item.name, status: res.status, error: (await res.text()).slice(0, 300) })
    continue
  }
  updated += 1
}

if (inserts.length) {
  const BATCH = 40
  for (let i = 0; i < inserts.length; i += BATCH) {
    const slice = inserts.slice(i, i + BATCH)
    const res = await fetch(`${url}/rest/v1/rpc/apply_customer_migration_batch`, {
      method: 'POST',
      headers: { ...authHeaders, Prefer: 'return=representation' },
      body: JSON.stringify({ p_rows: slice }),
    })
    const text = await res.text()
    let data
    try {
      data = JSON.parse(text)
    } catch {
      data = { ok: false, error: text.slice(0, 400) }
    }
    if (!res.ok || data?.ok === false) {
      errors.push({ batch: i / BATCH + 1, status: res.status, error: data?.error || text.slice(0, 400) })
      break
    }
    inserted += Number(data.inserted || 0)
  }
}

console.log(
  JSON.stringify(
    { updated, inserted, skipped: summary.wouldSkip, unchanged: summary.unchanged, errorCount: errors.length, errors: errors.slice(0, 5) },
    null,
    2,
  ),
)
if (errors.length) process.exit(1)
