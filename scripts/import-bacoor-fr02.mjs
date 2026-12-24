/**
 * Import Bacoor (FR02) customers, bookings, booking lines and installment payments
 * from the old platform export so the app matches it exactly.
 *
 * Idempotent: every row id is derived from the original booking / installment / patient id.
 * Requires migration 20261224000055_bacoor_fr02_booking_import.sql.
 *
 *   $env:IMAJICA_IMPORT_PASSWORD = '<HQ password>'
 *   node scripts/import-bacoor-fr02.mjs --dry-run
 *   node scripts/import-bacoor-fr02.mjs
 *
 * Flags:
 *   --dry-run            Load + match only, write nothing
 *   --skip-archive       Keep existing non-FR02 Bacoor sales (default archives them)
 *   --skip-cash-refresh  Do not rebuild the Cash on Branch register afterwards
 */
import crypto from 'node:crypto'
import { connectHq } from './lib/hqSupabase.mjs'
import { allocateLines, loadBacoorSource, manilaNoonIso, peso } from './lib/bacoorFr02Source.mjs'

const BRANCH_ID = '22222222-2222-2222-2222-222222222206'
const BRANCH_CODE = 'FR02'
const REF_PREFIX = `${BRANCH_CODE}-`
/** Export timestamp of the source snapshot; sales entered after this are never archived. */
const SOURCE_CUTOFF = '2026-12-24T03:28:19Z'
const ARCHIVE_REASON = 'Superseded by Bacoor FR02 full booking import (old platform export 2026-12-24)'

const args = new Set(process.argv.slice(2))
const DRY_RUN = args.has('--dry-run')

/** RFC 4122 v5-style UUID from a stable name. */
const NAMESPACE = 'imajica-legacy-import'
function stableUuid(name) {
  const h = crypto.createHash('sha1').update(`${NAMESPACE}:${name}`).digest()
  h[6] = (h[6] & 0x0f) | 0x50
  h[8] = (h[8] & 0x3f) | 0x80
  const hex = h.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const PAYMENT_METHODS = {
  CASH: 'cash',
  BANK: 'bank_transfer',
  'E-WALLET': 'gcash',
  'CREDIT CARD': 'credit_card',
  DEBIT: 'debit_card',
  "OWNER'S ACCOUNT": 'owners_account',
  QRPH: 'qr_ph',
}
function mapMethod(raw) {
  if (!raw) return 'other'
  const m = PAYMENT_METHODS[String(raw).trim().toUpperCase()]
  if (!m) throw new Error(`Unmapped payment method: ${raw}`)
  return m
}

const normName = (s) =>
  String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
const normPhone = (s) => {
  const d = String(s || '').replace(/\D/g, '')
  return d.length >= 10 ? d.slice(-10) : ''
}
const slug = (s) => normName(s).replace(/ /g, '-')

function chunk(arr, n) {
  const out = []
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n))
  return out
}

async function migrationApplied(db) {
  try {
    await db.request('GET', 'clients?select=legacy_patient_ref&limit=1')
    return true
  } catch {
    return false
  }
}

async function resolveStaff(db, names) {
  const staff = await db.selectAll('staff', 'select=id,full_name')
  const byName = new Map(staff.map((s) => [normName(s.full_name), s.id]))
  const out = new Map()
  const toCreate = []
  for (const name of names) {
    if (!name) continue
    const hit = byName.get(normName(name))
    if (hit) {
      out.set(name, hit)
      continue
    }
    const id = stableUuid(`${BRANCH_CODE}-staff-${slug(name)}`)
    const parts = name.trim().split(/\s+/)
    toCreate.push({
      id,
      code: `${BRANCH_CODE}-${slug(name).toUpperCase()}`,
      full_name: name.trim(),
      first_name: parts.slice(0, -1).join(' ') || parts[0],
      last_name: parts.length > 1 ? parts.at(-1) : null,
      role_id: 'STAFF',
      title: 'Staff',
      status: 'active',
      employment_type: 'Full-time',
    })
    out.set(name, id)
  }
  if (toCreate.length && !DRY_RUN) {
    await db.upsert('staff', toCreate, 'id')
    await db.upsert(
      'staff_branches',
      toCreate.map((s) => ({ staff_id: s.id, branch_id: BRANCH_ID, is_primary: true })),
      'staff_id,branch_id',
    )
  }
  return { map: out, created: toCreate.map((s) => s.full_name) }
}

async function resolveClients(db, patients, hasLegacyColumn) {
  const baseCols = 'id,code,full_name,phone,email,date_of_birth,gender,address,admin_notes,preferred_branch_id'
  const existing = hasLegacyColumn
    ? await db.selectAll(
        'clients',
        `select=${baseCols},legacy_patient_ref&or=(preferred_branch_id.eq.${BRANCH_ID},legacy_patient_ref.like.${BRANCH_CODE}:*)`,
      )
    : await db.selectAll('clients', `select=${baseCols}&preferred_branch_id=eq.${BRANCH_ID}`)
  const byRef = new Map()
  const byNote = new Map()
  const byNamePhone = new Map()
  const byName = new Map()
  for (const c of existing) {
    if (c.legacy_patient_ref) byRef.set(c.legacy_patient_ref, c)
    const note = String(c.admin_notes || '').match(/Legacy patient_id:\s*(\d+)/i)
    if (note && c.preferred_branch_id === BRANCH_ID) {
      const list = byNote.get(note[1]) ?? []
      list.push(c)
      byNote.set(note[1], list)
    }
    if (c.preferred_branch_id !== BRANCH_ID) continue
    const n = normName(c.full_name)
    const p = normPhone(c.phone)
    if (p) {
      const k = `${n}|${p}`
      byNamePhone.set(k, [...(byNamePhone.get(k) ?? []), c])
    }
    byName.set(n, [...(byName.get(n) ?? []), c])
  }

  const used = new Set([...byRef.values()].map((c) => c.id))
  const map = new Map()
  const patches = []
  const inserts = []
  const stats = { byRef: 0, byNote: 0, byNamePhone: 0, byName: 0, created: 0 }

  const pickFree = (list) => {
    const free = (list ?? []).filter((c) => !used.has(c.id) && !c.legacy_patient_ref)
    return free.length === 1 ? free[0] : null
  }

  for (const p of patients.sort((a, b) => a.patientId - b.patientId)) {
    const ref = `${BRANCH_CODE}:${p.patientId}`
    let client = byRef.get(ref)
    let how = client ? 'byRef' : null
    if (!client) {
      client = pickFree(byNote.get(String(p.patientId)))
      if (client) how = 'byNote'
    }
    const n = normName(p.fullName)
    if (!client && normPhone(p.phone)) {
      client = pickFree(byNamePhone.get(`${n}|${normPhone(p.phone)}`))
      if (client) how = 'byNamePhone'
    }
    if (!client) {
      client = pickFree(byName.get(n))
      if (client) how = 'byName'
    }

    if (client) {
      stats[how]++
      used.add(client.id)
      map.set(p.patientId, client.id)
      const patch = {}
      if (client.legacy_patient_ref !== ref) patch.legacy_patient_ref = ref
      if (!client.phone && p.phone) patch.phone = p.phone
      if (!client.email && p.email) patch.email = p.email
      if (!client.date_of_birth && p.birthdate) patch.date_of_birth = p.birthdate
      if (!client.gender && p.gender) patch.gender = p.gender
      if (!client.address && p.address) patch.address = p.address
      if (!client.preferred_branch_id) patch.preferred_branch_id = BRANCH_ID
      if (Object.keys(patch).length) patches.push({ id: client.id, patch })
      continue
    }

    stats.created++
    const id = stableUuid(`${BRANCH_CODE}-patient-${p.patientId}`)
    map.set(p.patientId, id)
    inserts.push({
      id,
      code: `${BRANCH_CODE}-P${p.patientId}`,
      full_name: p.fullName || `Patient ${p.patientId}`,
      email: p.email,
      phone: p.phone,
      date_of_birth: p.birthdate,
      gender: p.gender,
      address: p.address,
      preferred_branch_id: BRANCH_ID,
      status: 'active',
      legacy_patient_ref: ref,
      admin_notes: `Legacy patient_id: ${p.patientId} (Bacoor FR02 import)`,
    })
  }

  if (!DRY_RUN) {
    for (const { id, patch } of patches) {
      await db.request('PATCH', `clients?id=eq.${id}`, patch, { Prefer: 'return=minimal' })
    }
    if (inserts.length) await db.upsert('clients', inserts, 'id', 100)
  }
  return { map, stats, patched: patches.length }
}

function buildRows(src, clientMap, staffMap) {
  const sales = []
  const items = []
  const payments = []
  const byBooking = new Map(src.bookings.map((b) => [b.bookingId, b]))

  for (const b of src.bookings) {
    const saleId = stableUuid(`${BRANCH_CODE}-booking-${b.bookingId}`)
    const ref = `${REF_PREFIX}${b.bookingId}`
    const method = b.paymentCents > 0 ? mapMethod(b.paymentMethod) : null
    sales.push({
      id: saleId,
      client_id: clientMap.get(b.patientId),
      staff_id: staffMap.get(b.staffName) ?? null,
      subtotal: peso(b.paymentCents),
      total_amount: peso(b.paymentCents),
      status: b.status,
      created_at: b.startIso,
      invoice_number: ref,
      payment_type: b.paymentCents >= b.priceCents ? 'Full Payment' : 'Installment',
      booking_ref: ref,
      staff_name: b.staffName || null,
      lead_source: b.leadSource,
      contract_amount: peso(b.priceCents),
      payment_methods: method && method !== 'other' ? [method] : null,
    })
    allocateLines(b).forEach((l, idx) => {
      items.push({
        id: stableUuid(`${BRANCH_CODE}-booking-${b.bookingId}-line-${idx}`),
        sale_id: saleId,
        item_type: l.itemType,
        name: l.name,
        quantity: l.qty,
        unit_price: peso(l.unitCents),
        line_total: peso(l.lineCents),
        sku: null,
      })
    })
    if (b.paymentCents > 0) {
      payments.push({
        id: stableUuid(`${BRANCH_CODE}-booking-${b.bookingId}-payment`),
        sale_id: saleId,
        payment_reference: ref,
        payment_method: method,
        payment_status: 'paid',
        payment_amount: peso(b.paymentCents),
        payment_date: b.startIso,
      })
    }
  }

  for (const i of src.installments) {
    const b = byBooking.get(i.bookingId)
    const saleId = stableUuid(`${BRANCH_CODE}-installment-${i.installmentId}`)
    const ref = `${REF_PREFIX}${b.bookingId}`
    const paidAt = manilaNoonIso(i.paidDate)
    const method = mapMethod(i.paymentMethod)
    const itemName = b.services.map((s) => s.name).join(', ') || b.products.map((p) => p.name).join(', ') || 'Booking'
    sales.push({
      id: saleId,
      client_id: clientMap.get(b.patientId),
      staff_id: staffMap.get(b.staffName) ?? null,
      subtotal: peso(i.amountCents),
      total_amount: peso(i.amountCents),
      status: 'paid',
      created_at: paidAt,
      invoice_number: `${ref}-I${i.installmentId}`,
      payment_type: 'Installment Payment',
      booking_ref: ref,
      staff_name: b.staffName || null,
      lead_source: b.leadSource,
      contract_amount: peso(b.priceCents),
      payment_methods: method !== 'other' ? [method] : null,
    })
    items.push({
      id: stableUuid(`${BRANCH_CODE}-installment-${i.installmentId}-line-0`),
      sale_id: saleId,
      item_type: 'service',
      name: itemName,
      quantity: 1,
      unit_price: peso(i.amountCents),
      line_total: peso(i.amountCents),
      sku: null,
    })
    payments.push({
      id: stableUuid(`${BRANCH_CODE}-installment-${i.installmentId}-payment`),
      sale_id: saleId,
      payment_reference: `${ref}-I${i.installmentId}`,
      payment_method: method,
      payment_status: 'paid',
      payment_amount: peso(i.amountCents),
      payment_date: paidAt,
    })
  }
  return { sales, items, payments }
}

async function importSales(db, rows) {
  const itemsBySale = new Map()
  for (const it of rows.items) itemsBySale.set(it.sale_id, [...(itemsBySale.get(it.sale_id) ?? []), it])
  const paysBySale = new Map()
  for (const p of rows.payments) paysBySale.set(p.sale_id, [...(paysBySale.get(p.sale_id) ?? []), p])

  const totals = { sales: 0, items: 0, payments: 0 }
  const batches = chunk(rows.sales, 150)
  for (const [n, batch] of batches.entries()) {
    const ids = batch.map((s) => s.id)
    const res = await db.rpc('import_legacy_branch_sales', {
      p_branch_id: BRANCH_ID,
      p_sales: batch,
      p_items: ids.flatMap((id) => itemsBySale.get(id) ?? []),
      p_payments: ids.flatMap((id) => paysBySale.get(id) ?? []),
    })
    if (!res?.ok) throw new Error(`Import batch ${n + 1} failed: ${res?.error}`)
    totals.sales += res.sales
    totals.items += res.items
    totals.payments += res.payments
    process.stdout.write(`\r  imported batch ${n + 1}/${batches.length}`)
  }
  process.stdout.write('\n')
  return totals
}

async function archiveSuperseded(db) {
  let archived = 0
  for (;;) {
    const res = await db.rpc('archive_superseded_branch_sales', {
      p_branch_id: BRANCH_ID,
      p_keep_invoice_prefix: REF_PREFIX,
      p_cutoff: SOURCE_CUTOFF,
      p_reason: ARCHIVE_REASON,
      p_limit: 300,
    })
    if (!res?.ok) throw new Error(`Archive failed: ${res?.error}`)
    archived += res.archived
    process.stdout.write(`\r  archived ${archived} (remaining ${res.remaining})`)
    if (!res.remaining || !res.archived) break
  }
  process.stdout.write('\n')
  return archived
}

async function refreshCashRegister(db, fromDay) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date())
  let cursor = new Date(`${fromDay}T00:00:00Z`)
  const end = new Date(`${today}T00:00:00Z`)
  while (cursor <= end) {
    const next = new Date(cursor)
    next.setUTCDate(next.getUTCDate() + 7)
    const to = next > end ? end : new Date(next.getTime() - 86400000)
    await db.rpc('refresh_branch_cash_register_days', {
      p_branch_id: BRANCH_ID,
      p_from_day: cursor.toISOString().slice(0, 10),
      p_to_day: to.toISOString().slice(0, 10),
    })
    cursor = new Date(to.getTime() + 86400000)
  }
}

async function main() {
  const src = loadBacoorSource()
  console.log(
    `Source: ${src.bookings.length} bookings, ${src.installments.length} installments, ${src.patients.length} patients`,
  )

  const db = await connectHq()
  const hasMigration = await migrationApplied(db)
  if (!hasMigration && !DRY_RUN) {
    throw new Error(
      'Migration 20261224000055_bacoor_fr02_booking_import.sql is not applied yet (clients.legacy_patient_ref missing).',
    )
  }

  const staffNames = [...new Set(src.bookings.map((b) => b.staffName).filter(Boolean))]
  const staff = await resolveStaff(db, staffNames)
  console.log(`Staff: ${staff.map.size} matched/created${staff.created.length ? ` (new: ${staff.created.join(', ')})` : ''}`)

  const clients = await resolveClients(db, src.patients, hasMigration)
  console.log(`Customers: ${clients.map.size} linked`, JSON.stringify(clients.stats), `profiles patched: ${clients.patched}`)

  const rows = buildRows(src, clients.map, staff.map)
  const missingClient = rows.sales.filter((s) => !s.client_id).length
  if (missingClient) throw new Error(`${missingClient} sales have no client`)
  console.log(`Rows: ${rows.sales.length} sales, ${rows.items.length} lines, ${rows.payments.length} payments`)

  if (DRY_RUN) {
    const existing = await db.selectAll(
      'sales',
      `select=id&branch_id=eq.${BRANCH_ID}&created_at=lt.${SOURCE_CUTOFF}&invoice_number=not.like.${REF_PREFIX}*`,
    )
    console.log(`Dry run: would archive ${existing.length} superseded Bacoor sales. Nothing written.`)
    return
  }

  const totals = await importSales(db, rows)
  console.log('Imported:', JSON.stringify(totals))

  if (!args.has('--skip-archive')) {
    const archived = await archiveSuperseded(db)
    console.log(`Archived superseded sales: ${archived}`)
  }

  if (!args.has('--skip-cash-refresh')) {
    console.log('Rebuilding Cash on Branch register…')
    await refreshCashRegister(db, src.bookings[0] ? src.bookings.map((b) => b.startDate).sort()[0] : '2025-09-01')
    const st = await db.rpc('branch_cash_on_branch_state', {
      p_branch_id: BRANCH_ID,
      p_day: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date()),
    })
    console.log(`Cash on Branch today: ending ₱${st?.ending}`)
  }
  console.log('Done. Run: node scripts/verify-bacoor-fr02.mjs')
}

main().catch((err) => {
  console.error(err.message || err)
  process.exit(1)
})
