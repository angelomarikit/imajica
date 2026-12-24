/**
 * Loads the Bacoor (FR02) export from the old platform (imajica-new.intra-code.com)
 * and normalizes it for import + verification.
 *
 * Source root: IMAJICA_MIGRATION_DIR (default D:/Users/Toptier/Desktop/Imajica Migration)
 */
import fs from 'node:fs'
import path from 'node:path'

export const MIGRATION_DIR =
  process.env.IMAJICA_MIGRATION_DIR || 'D:/Users/Toptier/Desktop/Imajica Migration'
export const BACOOR_DIR = path.join(MIGRATION_DIR, 'data', 'branches', 'bacoor')
export const REFERENCE_XLSX = path.join(MIGRATION_DIR, 'output', 'bookings_bacoor_full.xlsx')

const MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
}

const pad = (n) => String(n).padStart(2, '0')

/** "December 23, 2026 16:40" (Manila wall clock) → { iso: UTC ISO string, date: 'YYYY-MM-DD' } */
export function parseManilaDateTime(raw) {
  const s = String(raw || '').trim()
  const m = s.match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/)
  if (!m) throw new Error(`Unrecognized date: ${s}`)
  const month = MONTHS[m[1].toLowerCase()]
  if (!month) throw new Error(`Unrecognized month: ${s}`)
  const y = Number(m[3])
  const d = Number(m[2])
  const hh = Number(m[4] ?? 12)
  const mm = Number(m[5] ?? 0)
  const date = `${y}-${pad(month)}-${pad(d)}`
  const iso = new Date(`${date}T${pad(hh)}:${pad(mm)}:00+08:00`).toISOString()
  return { iso, date }
}

/** 'YYYY-MM-DD' paid date → noon Manila, so it never drifts across a day boundary. */
export function manilaNoonIso(ymd) {
  return new Date(`${ymd}T12:00:00+08:00`).toISOString()
}

/** "August 29, 1989" → '1989-08-29' (null when blank / invalid). */
export function parseLongDate(raw) {
  try {
    const s = String(raw || '').trim()
    if (!s || /^n\/?a$/i.test(s) || s === '--') return null
    return parseManilaDateTime(s).date
  } catch {
    return null
  }
}

export const cents = (v) => Math.round(Number(String(v ?? 0).replace(/[^0-9.-]/g, '') || 0) * 100)
export const peso = (c) => Math.round(c) / 100

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function parseRemarks(raw) {
  if (!raw) return {}
  if (typeof raw === 'object') return raw
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

const titleName = (first, last) =>
  [first, last].map((x) => String(x || '').trim()).filter(Boolean).join(' ')

export function loadBacoorSource() {
  const bookingsDir = path.join(BACOOR_DIR, 'bookings_api')
  const instDir = path.join(BACOOR_DIR, 'installments_api')
  const patientsDir = path.join(BACOOR_DIR, 'patients')

  const bookings = []
  for (const f of fs.readdirSync(bookingsDir)) {
    if (!f.endsWith('.json') || f.startsWith('_')) continue
    const b = readJson(path.join(bookingsDir, f))
    if (String(b.branch_code || '').toUpperCase() !== 'FR02') {
      throw new Error(`Booking ${f} has branch_code ${b.branch_code}`)
    }
    const start = parseManilaDateTime(b.start_date)
    const remarks = parseRemarks(b.remarks)
    const services = (b.services || []).map((s) => ({
      id: s.service_id,
      name: String(s.service_name || 'Service').trim(),
      unitCents: cents(s.service_cost),
      qty: 1,
    }))
    const products = (b.products || []).map((p) => ({
      id: p.id,
      name: String(p.name || 'Product').trim(),
      unitCents: cents(p.retailed_price),
      qty: Math.max(1, Number(p.quantity) || 1),
    }))
    bookings.push({
      bookingId: Number(b.booking_id),
      patientId: Number(b.patient_id),
      status: String(b.status || '').toLowerCase() === 'paid' ? 'paid' : 'pending',
      startIso: start.iso,
      startDate: start.date,
      month: start.date.slice(0, 7),
      priceCents: cents(b.price),
      paymentCents: cents(b.payment),
      remarks,
      paymentMethod: String(remarks.payment_method || '').trim() || null,
      leadSource: String(remarks.lead_source || '').trim() || null,
      patientName: titleName(b.patient?.firstname, b.patient?.lastname),
      staffName: titleName(b.staff?.firstname, b.staff?.lastname),
      services,
      products,
    })
  }
  bookings.sort((a, b) => a.bookingId - b.bookingId)

  const installments = []
  for (const f of fs.readdirSync(instDir)) {
    if (!f.endsWith('.json') || f.startsWith('_')) continue
    const doc = readJson(path.join(instDir, f))
    for (const p of doc.payments || []) {
      installments.push({
        installmentId: Number(p.installment_id),
        bookingId: Number(p.booking_id),
        amountCents: cents(p.amount),
        paidDate: String(p.paid_date).slice(0, 10),
        month: String(p.paid_date).slice(0, 7),
        paymentMethod: String(p.payment_method || '').trim() || null,
      })
    }
  }
  installments.sort((a, b) => a.installmentId - b.installmentId)

  const patients = new Map()
  for (const f of fs.readdirSync(patientsDir)) {
    if (!f.endsWith('.json') || f.startsWith('_')) continue
    const doc = readJson(path.join(patientsDir, f))
    const p = doc.profile || {}
    const id = Number(p.patientId || doc.patientId)
    patients.set(id, {
      patientId: id,
      fullName: String(p.fullName || '').trim(),
      email: String(p.email || '').trim() || null,
      phone: String(p.contactNumber || '').trim() || null,
      birthdate: parseLongDate(p.birthdate),
      gender: String(p.gender || '').trim() || null,
      address: String(p.completeAddress || '').trim() || null,
      inRegistry: true,
    })
  }
  for (const b of bookings) {
    if (!patients.has(b.patientId)) {
      patients.set(b.patientId, {
        patientId: b.patientId,
        fullName: b.patientName || `Patient ${b.patientId}`,
        email: null, phone: null, birthdate: null, gender: null, address: null,
        inRegistry: false,
      })
    }
  }

  const bookingIds = new Set(bookings.map((b) => b.bookingId))
  const orphanInst = installments.filter((i) => !bookingIds.has(i.bookingId))
  if (orphanInst.length) throw new Error(`${orphanInst.length} installments reference unknown bookings`)

  return { bookings, installments, patients: [...patients.values()] }
}

/** Monthly tally per the reconciliation rules (amounts in cents). */
export function tallyByMonth(bookings, installments) {
  const months = new Map()
  const row = (m) => {
    if (!months.has(m)) months.set(m, { month: m, bookings: 0, initialCents: 0, installmentCents: 0, patients: new Set() })
    return months.get(m)
  }
  for (const b of bookings) {
    const r = row(b.month)
    r.bookings++
    r.initialCents += b.paymentCents
    r.patients.add(b.patientId)
  }
  for (const i of installments) row(i.month).installmentCents += i.amountCents
  return [...months.values()]
    .map((r) => ({ ...r, totalCents: r.initialCents + r.installmentCents, uniquePatients: r.patients.size }))
    .sort((a, b) => b.month.localeCompare(a.month))
}

/**
 * Split the amount paid at booking across service + product lines (proportional to list value)
 * so sale_items.line_total always sums to the booking payment exactly.
 */
export function allocateLines(booking) {
  const lines = [
    ...booking.services.map((s) => ({ ...s, itemType: 'service' })),
    ...booking.products.map((p) => ({ ...p, itemType: 'product' })),
  ]
  if (!lines.length) {
    lines.push({ id: null, name: 'Booking', unitCents: booking.priceCents, qty: 1, itemType: 'service' })
  }
  const listTotal = lines.reduce((s, l) => s + l.unitCents * l.qty, 0)
  let remaining = booking.paymentCents
  return lines.map((l, idx) => {
    let share
    if (idx === lines.length - 1) share = remaining
    else if (listTotal > 0) share = Math.round((booking.paymentCents * l.unitCents * l.qty) / listTotal)
    else share = Math.round(booking.paymentCents / lines.length)
    remaining -= share
    return { ...l, lineCents: share }
  })
}
