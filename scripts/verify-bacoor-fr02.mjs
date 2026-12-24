/**
 * Verify the Bacoor (FR02) import against the old platform export.
 * Recomputes every acceptance number from the database and compares it with
 * output/bookings_bacoor_full.xlsx (Bookings, Installment_Payments, Products, Customers, Monthly_Tally).
 * Exits 1 on any difference (amounts compared to the centavo).
 *
 *   $env:IMAJICA_IMPORT_PASSWORD = '<HQ password>'
 *   node scripts/verify-bacoor-fr02.mjs
 */
import XLSX from 'xlsx'
import { connectHq } from './lib/hqSupabase.mjs'
import { REFERENCE_XLSX, cents } from './lib/bacoorFr02Source.mjs'

const BRANCH_ID = '22222222-2222-2222-2222-222222222206'
const REF_PREFIX = 'FR02-'

const EXPECTED = {
  bookings: 2360,
  paid: 2288,
  pending: 72,
  minId: 578,
  maxId: 9005,
  firstDate: '2025-09-05',
  paymentCents: 1863570440,
  priceCents: 2074942500,
  installments: 241,
  installmentCents: 132744100,
  productLines: 1880,
  customers: 908,
  dec: { month: '2026-12', salesCents: 160643100, initialCents: 150193300, installmentCents: 10449800, bookings: 158, paid: 140, pending: 18, clients: 117 },
}

const failures = []
let checks = 0
function check(label, actual, expected) {
  checks++
  if (actual !== expected) failures.push(`${label}: expected ${fmt(expected)}, got ${fmt(actual)}`)
}
const fmt = (v) => (typeof v === 'number' ? String(v) : JSON.stringify(v))
const pesoStr = (c) => `₱${(c / 100).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`

const manilaDay = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date(iso))

function readSheet(wb, name) {
  const ws = wb.Sheets[name]
  if (!ws) throw new Error(`Reference sheet ${name} missing`)
  return XLSX.utils.sheet_to_json(ws, { defval: null })
}

function monthEnd(month) {
  const [y, m] = month.split('-').map(Number)
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
}

async function main() {
  const wb = XLSX.readFile(REFERENCE_XLSX)
  const refBookings = readSheet(wb, 'Bookings')
  const refInst = readSheet(wb, 'Installment_Payments')
  const refProducts = readSheet(wb, 'Products')
  const refCustomers = readSheet(wb, 'Customers')
  const refMonthly = readSheet(wb, 'Monthly_Tally')

  const db = await connectHq()

  const sales = await db.selectAll(
    'sales',
    `select=id,client_id,total_amount,contract_amount,status,created_at,invoice_number,booking_ref,payment_type,lead_source&branch_id=eq.${BRANCH_ID}&order=id.asc`,
  )
  const live = sales.filter((s) => (s.lead_source || '') !== 'Migration')
  const imported = live.filter((s) => String(s.booking_ref || '').startsWith(REF_PREFIX))
  const others = live.filter((s) => !String(s.booking_ref || '').startsWith(REF_PREFIX))
  const migrationRows = sales.length - live.length

  const isInst = (s) => String(s.payment_type || '').toLowerCase() === 'installment payment'
  const bookingSales = imported.filter((s) => !isInst(s))
  const instSales = imported.filter(isInst)

  const bookingIdOf = (s) => Number(String(s.booking_ref).slice(REF_PREFIX.length))
  const instIdOf = (s) => Number(String(s.invoice_number).split('-I').at(-1))

  // --- Bookings ---------------------------------------------------------
  const dbBookings = new Map()
  for (const s of bookingSales) {
    const id = bookingIdOf(s)
    if (dbBookings.has(id)) failures.push(`Duplicate booking sale for booking ${id}`)
    dbBookings.set(id, s)
  }
  const ids = [...dbBookings.keys()].sort((a, b) => a - b)
  check('All-time bookings', dbBookings.size, EXPECTED.bookings)
  check('All-time Paid bookings', bookingSales.filter((s) => s.status === 'paid').length, EXPECTED.paid)
  check('All-time pending bookings', bookingSales.filter((s) => s.status === 'pending').length, EXPECTED.pending)
  check('First booking ID', ids[0], EXPECTED.minId)
  check('Last booking ID', ids.at(-1), EXPECTED.maxId)
  check('First booking date', bookingSales.map((s) => manilaDay(s.created_at)).sort()[0], EXPECTED.firstDate)
  const sumPay = bookingSales.reduce((n, s) => n + cents(s.total_amount), 0)
  const sumPrice = bookingSales.reduce((n, s) => n + cents(s.contract_amount), 0)
  check('Sum paid at booking (centavos)', sumPay, EXPECTED.paymentCents)
  check('Sum booking prices (centavos)', sumPrice, EXPECTED.priceCents)

  // --- Installments -----------------------------------------------------
  const dbInst = new Map(instSales.map((s) => [instIdOf(s), s]))
  check('Installment payments', dbInst.size, EXPECTED.installments)
  check(
    'Installment total (centavos)',
    instSales.reduce((n, s) => n + cents(s.total_amount), 0),
    EXPECTED.installmentCents,
  )

  const instByBooking = new Map()
  for (const s of instSales) {
    const id = bookingIdOf(s)
    instByBooking.set(id, (instByBooking.get(id) ?? 0) + cents(s.total_amount))
  }

  // --- Per-booking comparison with the reference Bookings sheet ----------
  let bookingDiffs = 0
  const refIds = new Set()
  for (const r of refBookings) {
    const id = Number(r['Booking ID'])
    refIds.add(id)
    const s = dbBookings.get(id)
    const problems = []
    if (!s) problems.push('missing')
    else {
      if (manilaDay(s.created_at) !== r.Date) problems.push(`date ${manilaDay(s.created_at)} vs ${r.Date}`)
      if (cents(s.total_amount) !== cents(r['Payment (on booking)'])) problems.push(`payment ${s.total_amount} vs ${r['Payment (on booking)']}`)
      if (cents(s.contract_amount) !== cents(r.Price)) problems.push(`price ${s.contract_amount} vs ${r.Price}`)
      const status = s.status === 'paid' ? 'Paid' : 'pending'
      if (status !== r.Status) problems.push(`status ${status} vs ${r.Status}`)
      const instPaid = instByBooking.get(id) ?? 0
      if (instPaid !== cents(r['Installments Paid'])) problems.push(`installments ${instPaid / 100} vs ${r['Installments Paid']}`)
      const balance = Math.max(0, cents(s.contract_amount) - cents(s.total_amount) - instPaid)
      if (balance !== cents(r.Balance)) problems.push(`balance ${balance / 100} vs ${r.Balance}`)
    }
    if (problems.length) {
      bookingDiffs++
      if (bookingDiffs <= 20) failures.push(`Booking ${id}: ${problems.join('; ')}`)
    }
  }
  for (const id of dbBookings.keys()) {
    if (!refIds.has(id)) {
      bookingDiffs++
      failures.push(`Booking ${id} is in the database but not in the reference`)
    }
  }
  checks++
  if (bookingDiffs > 20) failures.push(`…${bookingDiffs - 20} more booking differences`)

  // --- Installments vs reference ----------------------------------------
  for (const r of refInst) {
    const s = dbInst.get(Number(r['Installment ID']))
    checks++
    if (!s) {
      failures.push(`Installment ${r['Installment ID']} missing`)
      continue
    }
    if (bookingIdOf(s) !== Number(r['Booking ID']) || manilaDay(s.created_at) !== r['Paid Date'] || cents(s.total_amount) !== cents(r.Amount)) {
      failures.push(`Installment ${r['Installment ID']}: db ${bookingIdOf(s)} ${manilaDay(s.created_at)} ${s.total_amount} vs ref ${r['Booking ID']} ${r['Paid Date']} ${r.Amount}`)
    }
  }

  // --- Product lines ----------------------------------------------------
  const bookingSaleIds = bookingSales.map((s) => s.id)
  const items = []
  for (let i = 0; i < bookingSaleIds.length; i += 150) {
    const chunk = bookingSaleIds.slice(i, i + 150)
    items.push(...(await db.request('GET', `sale_items?select=sale_id,item_type,line_total,quantity&sale_id=in.(${chunk.join(',')})`)))
  }
  check('Product lines', items.filter((i) => i.item_type === 'product').length, EXPECTED.productLines)
  check('Product lines (reference sheet)', refProducts.length, EXPECTED.productLines)
  const lineSum = new Map()
  for (const it of items) lineSum.set(it.sale_id, (lineSum.get(it.sale_id) ?? 0) + cents(it.line_total))
  let lineDiffs = 0
  for (const s of bookingSales) if ((lineSum.get(s.id) ?? 0) !== cents(s.total_amount)) lineDiffs++
  check('Bookings whose lines do not add up to the payment', lineDiffs, 0)

  // --- Customers --------------------------------------------------------
  const linked = await db.selectAll('clients', 'select=id,legacy_patient_ref&legacy_patient_ref=like.FR02:*')
  check('Customers linked to FR02 patient ids', linked.length, EXPECTED.customers)
  check('Customers (reference sheet)', refCustomers.length, EXPECTED.customers)
  const refPatientIds = new Set(refCustomers.map((r) => `FR02:${r['Patient ID']}`))
  const missingPatients = [...refPatientIds].filter((r) => !linked.some((c) => c.legacy_patient_ref === r))
  check('Reference patients without a linked customer', missingPatients.length, 0)
  const clientRefById = new Map(linked.map((c) => [c.id, c.legacy_patient_ref]))
  const refPatientByBooking = new Map(refBookings.map((r) => [Number(r['Booking ID']), `FR02:${r['Patient ID']}`]))
  let wrongClient = 0
  for (const [id, s] of dbBookings) if (clientRefById.get(s.client_id) !== refPatientByBooking.get(id)) wrongClient++
  check('Bookings linked to the wrong customer', wrongClient, 0)

  // --- Other sales that would change the dashboard ---------------------
  check('Non-FR02 Bacoor sales counted by the dashboard', others.length, 0)
  if (others.length) {
    failures.push(
      `  extra sales: ${others
        .slice(0, 10)
        .map((s) => `${s.invoice_number} ${manilaDay(s.created_at)} ₱${s.total_amount}`)
        .join(', ')}`,
    )
  }

  // --- Monthly tally (rules 1–5) vs Monthly_Tally + dashboard RPC -------
  const months = new Map()
  const row = (m) => {
    if (!months.has(m)) months.set(m, { bookings: 0, initial: 0, inst: 0, patients: new Set(), paid: 0, pending: 0 })
    return months.get(m)
  }
  for (const s of bookingSales) {
    const r = row(manilaDay(s.created_at).slice(0, 7))
    r.bookings++
    r.initial += cents(s.total_amount)
    if (s.client_id) r.patients.add(s.client_id)
    if (s.status === 'paid') r.paid++
    else r.pending++
  }
  for (const s of instSales) row(manilaDay(s.created_at).slice(0, 7)).inst += cents(s.total_amount)

  const today = manilaDay(new Date().toISOString())
  const table = []
  for (const ref of refMonthly) {
    const m = ref.Month
    const r = months.get(m) ?? { bookings: 0, initial: 0, inst: 0, patients: new Set() }
    check(`${m} bookings`, r.bookings, Number(ref.Bookings))
    check(`${m} initial payments (centavos)`, r.initial, cents(ref['Initial Payments']))
    check(`${m} installment payments (centavos)`, r.inst, cents(ref['Installment Payments']))
    check(`${m} monthly sales (centavos)`, r.initial + r.inst, cents(ref['Total Sales']))
    check(`${m} unique patients`, r.patients.size, Number(ref['Unique Patients']))

    const to = monthEnd(m) < today ? monthEnd(m) : today
    const dash = await db.rpc('branch_dashboard_sales_summary', {
      p_branch_id: BRANCH_ID,
      p_from: `${m}-01`,
      p_to: to,
      p_today: today,
    })
    if (!dash?.ok) {
      failures.push(`${m} dashboard RPC failed: ${dash?.error}`)
      continue
    }
    check(`${m} dashboard sales (centavos)`, cents(dash.range_sales), cents(ref['Total Sales']))
    check(`${m} dashboard completed bookings`, Number(dash.bookings), Number(ref.Bookings))
    check(`${m} dashboard patients`, Number(dash.patients), Number(ref['Unique Patients']))
    table.push({
      month: m,
      bookings: `${dash.bookings}/${ref.Bookings}`,
      patients: `${dash.patients}/${ref['Unique Patients']}`,
      sales: `${pesoStr(cents(dash.range_sales))} / ${pesoStr(cents(ref['Total Sales']))}`,
    })
  }

  const dec = months.get(EXPECTED.dec.month)
  check('Dec 2026 monthly sales (centavos)', dec ? dec.initial + dec.inst : 0, EXPECTED.dec.salesCents)
  check('Dec 2026 initial payments (centavos)', dec?.initial ?? 0, EXPECTED.dec.initialCents)
  check('Dec 2026 installment payments (centavos)', dec?.inst ?? 0, EXPECTED.dec.installmentCents)
  check('Dec 2026 completed bookings', dec?.bookings ?? 0, EXPECTED.dec.bookings)
  check('Dec 2026 Paid', dec?.paid ?? 0, EXPECTED.dec.paid)
  check('Dec 2026 pending', dec?.pending ?? 0, EXPECTED.dec.pending)
  check('Dec 2026 total clients', dec?.patients.size ?? 0, EXPECTED.dec.clients)

  // --- Booking List (server-paginated) ----------------------------------
  const list = await db.rpc('branch_booking_list', { p_branch_id: BRANCH_ID, p_search: null, p_limit: 1, p_offset: 0 })
  if (!list?.ok) failures.push(`Booking List RPC failed: ${list?.error}`)
  else check('Booking List total rows', Number(list.total), EXPECTED.bookings)

  console.log(`Bacoor FR02 verification — ${sales.length} Bacoor sales in DB (${migrationRows} hidden Migration rows)`)
  console.table(table)
  if (failures.length) {
    console.error(`\nFAILED: ${failures.length} difference(s) across ${checks} checks`)
    for (const f of failures) console.error(`  - ${f}`)
    process.exit(1)
  }
  console.log(`\nPASSED: ${checks} checks, zero differences.`)
  console.log(
    `Dec 2026: ${pesoStr(EXPECTED.dec.salesCents)} sales, ${EXPECTED.dec.bookings} bookings, ${EXPECTED.dec.clients} clients. All-time: ${EXPECTED.bookings} bookings.`,
  )
}

main().catch((err) => {
  console.error(err.message || err)
  process.exit(1)
})
