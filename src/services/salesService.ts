import type { PaymentMethod, Sale } from '@/types'
import { isSupabaseConfigured, supabase } from '@/lib/supabase'
import { getBranches } from '@/services/branchService'
import {
  buildClientsFromSales,
  recomputeClientSalesProfile,
  syncClientsFromImportedSales,
} from '@/services/clientSalesProfileService'
import { getClientById, getClients, saveClient } from '@/services/clientService'
import { safeLocalSetItem } from '@/utils/safeLocalStorage'
import { mapBookingAuthError, requireSupabaseSession } from '@/utils/supabaseSession'
import { isUuid } from '@/utils/uuid'
import { applySaleStock, reverseSaleStock } from '@/services/inventoryService'
import { markSupabaseOp, shouldThrottleSupabaseOp } from '@/utils/supabaseLoadThrottle'

/** Clinic share of an outsourced doctor's-procedure order (customer still pays 100%). */
export const CLINIC_NET_RATE = 0.8
export const DOCTOR_FEE_RATE = 0.2
/** Hendra Sandigan is staff — her name on a doctor's procedure pays 5%, not the 20% outsourced rate. */
export const HENDRA_DOCTOR_EMAIL = 'hendra.sandigan@imajica.com'
export const HENDRA_DOCTOR_FEE_RATE = 0.05

function roundMoney(n: number) {
  return Math.round(n * 100) / 100
}

/** True when the typed doctor is Hendra (name or her clinic email). */
export function isHendraDoctorName(value: string | null | undefined): boolean {
  const raw = (value || '').trim().toLowerCase()
  if (!raw) return false
  if (raw.includes(HENDRA_DOCTOR_EMAIL)) return true
  const name = raw
    .replace(/^(dr\.?|dra\.?)\s+/, '')
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (name === 'hendra') return true
  return name.startsWith('hendra ') && name.includes('sandigan')
}

export function doctorFeeRateForName(name: string | null | undefined): number {
  return isHendraDoctorName(name) ? HENDRA_DOCTOR_FEE_RATE : DOCTOR_FEE_RATE
}

/** Her login — Doctors Commission page and the 16–end payroll line. */
export function isHendraCommissionAccount(input: {
  email?: string | null
  fullName?: string | null
  matchEmails?: string[] | null
}): boolean {
  const emails = [input.email, ...(input.matchEmails ?? [])]
    .map((e) => (e || '').trim().toLowerCase())
    .filter(Boolean)
  if (emails.includes(HENDRA_DOCTOR_EMAIL)) return true
  const name = (input.fullName || '').toLowerCase()
  return name.includes('hendra') && name.includes('sandigan')
}

export function resolveDoctorProcedureSplit(input: {
  serviceTotal: number
  doctorName?: string | null
  storedFee?: number | null
  storedNet?: number | null
}): { rate: number; doctorFeeAmount: number; clinicNetAmount: number } {
  const total = Math.max(0, Number(input.serviceTotal) || 0)
  const rate = doctorFeeRateForName(input.doctorName)
  if (isHendraDoctorName(input.doctorName)) {
    const doctorFeeAmount = roundMoney(total * rate)
    return { rate, doctorFeeAmount, clinicNetAmount: roundMoney(total - doctorFeeAmount) }
  }
  const doctorFeeAmount =
    input.storedFee != null && Number.isFinite(Number(input.storedFee))
      ? Number(input.storedFee)
      : roundMoney(total * rate)
  const clinicNetAmount =
    input.storedNet != null && Number.isFinite(Number(input.storedNet))
      ? Number(input.storedNet)
      : roundMoney(total - doctorFeeAmount)
  return { rate, doctorFeeAmount, clinicNetAmount }
}

/**
 * Amount recognized as clinic sales for dashboards, commissions, and reports.
 * Doctor's procedure lines use the clinic share of that line (80% outsourced, 95% when the doctor is Hendra).
 * Do not use for Cash on Hand — use cashCollectedFromSale / cashCollectedFromSales instead.
 */
export function clinicRecognizedAmount(
  sale: Pick<Sale, 'totalAmount' | 'isDoctorsProcedure' | 'doctorName'>,
): number {
  const gross = sale.totalAmount || 0
  if (!sale.isDoctorsProcedure) return gross
  return resolveDoctorProcedureSplit({
    serviceTotal: gross,
    doctorName: sale.doctorName,
  }).clinicNetAmount
}

function saleHeaderId(saleId: string): string {
  const sep = saleId.indexOf(':')
  return sep > 0 ? saleId.slice(0, sep) : saleId
}

function isExcludedPaymentStatus(status: string | null | undefined): boolean {
  const s = String(status || '').toLowerCase()
  return s === 'failed' || s === 'cancelled' || s === 'refunded'
}

/**
 * Physical cash collected for one sale line header.
 * Uses paymentBreakdown cash amounts (gross till cash, including Medical Procedure).
 * Never uses clinicRecognizedAmount / clinic net.
 */
export function cashCollectedFromSale(
  sale: Pick<
    Sale,
    'paymentBreakdown' | 'paymentMethod' | 'paymentMethods' | 'totalAmount' | 'status'
  >,
): number {
  const breakdown = sale.paymentBreakdown
  if (breakdown && breakdown.length) {
    return roundMoney(
      breakdown.reduce((sum, row) => {
        if (isExcludedPaymentStatus(row.status)) return sum
        if (row.method !== 'cash') return sum
        return sum + (Number(row.amount) || 0)
      }, 0),
    )
  }
  const methods =
    sale.paymentMethods && sale.paymentMethods.length
      ? sale.paymentMethods
      : sale.paymentMethod
        ? [sale.paymentMethod]
        : []
  if (methods.length === 1 && methods[0] === 'cash') {
    return roundMoney(Number(sale.totalAmount) || 0)
  }
  if (methods.length === 0 && sale.paymentMethod === 'cash') {
    return roundMoney(Number(sale.totalAmount) || 0)
  }
  return 0
}

/**
 * Sum cash collected across sale lines without double-counting multi-item headers.
 * When breakdown is missing, cash-only headers contribute the sum of line totals (gross).
 */
export function cashCollectedFromSales(sales: Sale[]): number {
  const byHeader = new Map<string, Sale[]>()
  for (const s of sales) {
    const hid = saleHeaderId(s.id)
    const list = byHeader.get(hid) ?? []
    list.push(s)
    byHeader.set(hid, list)
  }
  let total = 0
  for (const lines of byHeader.values()) {
    const head = lines[0]!
    if (head.paymentBreakdown && head.paymentBreakdown.length) {
      total += cashCollectedFromSale(head)
      continue
    }
    const methods =
      head.paymentMethods && head.paymentMethods.length
        ? head.paymentMethods
        : head.paymentMethod
          ? [head.paymentMethod]
          : []
    if (methods.length === 1 && methods[0] === 'cash') {
      total += roundMoney(lines.reduce((n, l) => n + (Number(l.totalAmount) || 0), 0))
    }
  }
  return roundMoney(total)
}

const EXTRA_KEY = 'imajica_analytics_sales'
const CHANGE = 'imajica:analytics-changed'

let importedSales: Sale[] = []
/** Live booking sales loaded from Supabase (persist across devices / re-login) */
let remoteLiveSales: Sale[] = []
let loadPromise: Promise<void> | null = null
let loaded = false
/** Tracks which branch scope was used for the warm cache (undefined = all branches). */
let cacheScopeBranchId: string | undefined = undefined

/** Live ops use Supabase only — localStorage sales are not authoritative. */
function opsUseSupabaseOnly(): boolean {
  return isSupabaseConfigured
}

export function resetSalesCache(): void {
  loaded = false
  loadPromise = null
  cacheScopeBranchId = undefined
  if (opsUseSupabaseOnly()) {
    try {
      localStorage.removeItem(EXTRA_KEY)
    } catch {
      /* ignore */
    }
  }
}

function emitChange() {
  window.dispatchEvent(new Event(CHANGE))
}

function readExtraSales(): Sale[] {
  try {
    const raw = localStorage.getItem(EXTRA_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as Sale[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function isRemoteLineId(id: string): boolean {
  return /^[0-9a-f-]{36}:/i.test(id)
}

/** Drop stale local `sale-live-*` mirrors when Supabase already has that booking. */
function pruneExtraSalesAgainstRemote(extra: Sale[]): Sale[] {
  const remoteBookingKeys = new Set(
    remoteLiveSales.map((s) => bookingMatchKey(s)).filter(Boolean),
  )
  return extra.filter((s) => {
    if (!s.id.startsWith('sale-live-')) return true
    return !remoteBookingKeys.has(bookingMatchKey(s))
  })
}

function mergeSales(): Sale[] {
  if (opsUseSupabaseOnly()) {
    return [...remoteLiveSales].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }
  const importIds = new Set(importedSales.map((s) => s.id))
  const remoteIds = new Set(remoteLiveSales.map((s) => s.id))
  const rawExtra = readExtraSales().filter((s) => !importIds.has(s.id) && !remoteIds.has(s.id))
  const extra = pruneExtraSalesAgainstRemote(rawExtra)
  if (extra.length !== rawExtra.length) {
    try {
      safeLocalSetItem(EXTRA_KEY, JSON.stringify(extra.slice(0, 80)))
    } catch {
      /* ignore */
    }
  }
  return [...extra, ...remoteLiveSales, ...importedSales].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  )
}

/** Push every sale patient into Customer Registry (latest bookings first). */
export function syncClientsFromSalesRegistry(): void {
  const clients = buildClientsFromSales(mergeSales())
  syncClientsFromImportedSales(clients)
}

function touchClientFromSale(sale: Sale, all: Sale[]) {
  const client = getClientById(sale.clientId)
  if (client) {
    const profile = recomputeClientSalesProfile(client.id, all, client.fullName || sale.clientName)
    saveClient({
      ...client,
      preferredBranchId: sale.branchId || client.preferredBranchId,
      preferredBranchName: sale.branchName || client.preferredBranchName,
      totalSpent: profile.contractValue,
      lastPurchaseAt: sale.createdAt,
      lastSaleId: sale.id,
      totalVisits: Math.max(client.totalVisits ?? 0, 1),
      sessionsCount: profile.sessionsCount,
    })
  } else {
    // Also try match by name in case local id differs from sale client_id
    const byName = getClients().find(
      (c) =>
        c.fullName.trim().toLowerCase() === (sale.clientName || '').trim().toLowerCase(),
    )
    if (byName) {
      const profile = recomputeClientSalesProfile(byName.id, all, byName.fullName || sale.clientName)
      saveClient({
        ...byName,
        preferredBranchId: sale.branchId || byName.preferredBranchId,
        preferredBranchName: sale.branchName || byName.preferredBranchName,
        totalSpent: profile.contractValue,
        lastPurchaseAt: sale.createdAt,
        lastSaleId: sale.id,
        totalVisits: Math.max(byName.totalVisits ?? 0, 1),
        sessionsCount: profile.sessionsCount,
      })
      return
    }
    const built = buildClientsFromSales(all).find(
      (c) =>
        c.id === sale.clientId ||
        c.fullName.trim().toLowerCase() === (sale.clientName || '').trim().toLowerCase(),
    )
    if (built) syncClientsFromImportedSales([built])
  }
}

type RemoteSaleRow = {
  id: string
  client_id: string | null
  branch_id: string
  staff_name: string | null
  doctor_name: string | null
  is_doctors_procedure?: boolean | null
  doctor_fee_amount?: number | null
  clinic_net_amount?: number | null
  total_amount: number
  status: string
  created_at: string
  invoice_number: string | null
  payment_type: string | null
  booking_ref: string | null
  lead_source: string | null
  referred_by_name: string | null
  referred_by_client_id: string | null
  contract_amount: number | null
  payment_methods?: string[] | null
  sale_items:
    | Array<{
        id: string
        name: string
        quantity: number
        unit_price: number
        line_total: number
        item_type: string
        sku: string | null
        sessions_total: number | null
        sessions_completed: number | null
      }>
    | null
  payments:
    | Array<{
        payment_method: string
        payment_status: string
        payment_amount?: number | null
      }>
    | null
  clients: { full_name: string } | { full_name: string }[] | null
  branches: { name: string } | { name: string }[] | null
}

function oneName(
  value: { full_name?: string; name?: string } | { full_name?: string; name?: string }[] | null,
  key: 'full_name' | 'name',
): string {
  if (!value) return ''
  const row = Array.isArray(value) ? value[0] : value
  return (row?.[key] as string | undefined) || ''
}

function branchNameFor(branchId: string, nested?: RemoteSaleRow['branches']): string {
  const fromJoin = oneName(nested ?? null, 'name')
  if (fromJoin) return fromJoin
  return getBranches().find((b) => b.id === branchId)?.name || 'Branch'
}

/** Normalize DB / UI payment_method strings to the app PaymentMethod union. */
function normalizePaymentMethod(raw: string | null | undefined): PaymentMethod | null {
  const key = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  if (!key) return null
  const aliases: Record<string, PaymentMethod> = {
    cash: 'cash',
    credit_card: 'credit_card',
    creditcard: 'credit_card',
    card: 'credit_card',
    debit_card: 'debit_card',
    debitcard: 'debit_card',
    qr_ph: 'qr_ph',
    qrph: 'qr_ph',
    qr: 'qr_ph',
    owners_account: 'owners_account',
    ownersaccount: 'owners_account',
    paymongo: 'paymongo',
    bank_transfer: 'bank_transfer',
    banktransfer: 'bank_transfer',
    gcash: 'gcash',
    paymaya: 'paymaya',
    other: 'other',
  }
  return aliases[key] ?? null
}

function paymentMethodsFromPayments(
  payments: Array<{ payment_method: string }> | null | undefined,
): PaymentMethod[] {
  const out: PaymentMethod[] = []
  for (const p of payments ?? []) {
    const method = normalizePaymentMethod(p.payment_method)
    if (method && !out.includes(method)) out.push(method)
  }
  return out
}

function paymentMethodsFromHeaderArray(raw: string[] | null | undefined): PaymentMethod[] {
  const out: PaymentMethod[] = []
  for (const m of raw ?? []) {
    const method = normalizePaymentMethod(m)
    if (method && !out.includes(method)) out.push(method)
  }
  return out
}

/** Canonical tender list for display — never assume cash. */
export function resolveSalePaymentMethods(
  sale: Pick<Sale, 'paymentBreakdown' | 'paymentMethods' | 'paymentMethod'>,
): PaymentMethod[] {
  if (sale.paymentBreakdown?.length) {
    const out: PaymentMethod[] = []
    for (const row of sale.paymentBreakdown) {
      if (row.method && !out.includes(row.method)) out.push(row.method)
    }
    if (out.length) return out
  }
  if (sale.paymentMethods?.length) return [...sale.paymentMethods]
  if (sale.paymentMethod && sale.paymentMethod !== 'other') {
    const m = normalizePaymentMethod(sale.paymentMethod) || sale.paymentMethod
    if (m && m !== 'other') return [m as PaymentMethod]
  }
  return []
}

function paymentBreakdownFromPayments(
  payments:
    | Array<{
        payment_method: string
        payment_status?: string
        payment_amount?: number | null
      }>
    | null
    | undefined,
): Sale['paymentBreakdown'] {
  const out: NonNullable<Sale['paymentBreakdown']> = []
  for (const p of payments ?? []) {
    const method = normalizePaymentMethod(p.payment_method)
    if (!method) continue
    const amount = Number(p.payment_amount)
    if (!Number.isFinite(amount)) continue
    out.push({
      method,
      amount,
      status: p.payment_status || undefined,
    })
  }
  return out.length ? out : undefined
}

function mapRemoteSales(rows: RemoteSaleRow[]): Sale[] {
  const out: Sale[] = []
  for (const row of rows) {
    const fromJoin = oneName(row.clients, 'full_name')
    const fromLocal = row.client_id ? getClientById(row.client_id)?.fullName : undefined
    const clientName = fromJoin || fromLocal || 'Client'
    const branchName = branchNameFor(row.branch_id, row.branches)
    const fromPayments = paymentMethodsFromPayments(row.payments)
    const fromHeader = paymentMethodsFromHeaderArray(row.payment_methods)
    const paymentMethods = fromPayments.length ? fromPayments : fromHeader
    const paymentBreakdown = paymentBreakdownFromPayments(row.payments)
    const paymentMethod = paymentMethods[0] ?? ('other' as PaymentMethod)
    const items = row.sale_items?.length
      ? row.sale_items
      : [
          {
            id: row.id,
            name: 'Sale',
            quantity: 1,
            unit_price: Number(row.total_amount),
            line_total: Number(row.total_amount),
            item_type: 'service',
            sku: null,
            sessions_total: null,
            sessions_completed: null,
          },
        ]

    items.forEach((item, index) => {
      const itemType =
        item.item_type === 'package' || item.item_type === 'product' || item.item_type === 'service'
          ? item.item_type
          : 'service'
      out.push({
        id: `${row.id}:${item.id || index}`,
        invoiceNumber: row.invoice_number || row.booking_ref || row.id.slice(0, 8),
        clientId: row.client_id || '',
        clientName,
        branchId: row.branch_id,
        branchName,
        staffName: row.staff_name || undefined,
        doctorName: row.doctor_name || undefined,
        isDoctorsProcedure: Boolean(row.is_doctors_procedure),
        doctorFeeAmount:
          row.doctor_fee_amount != null && Number.isFinite(Number(row.doctor_fee_amount))
            ? Number(row.doctor_fee_amount)
            : undefined,
        clinicNetAmount:
          row.clinic_net_amount != null && Number.isFinite(Number(row.clinic_net_amount))
            ? Number(row.clinic_net_amount)
            : undefined,
        treatmentOrPackage: item.name,
        itemType,
        paymentType: row.payment_type || 'Full Payment',
        bookingRef: row.booking_ref || row.invoice_number || undefined,
        sku: item.sku || undefined,
        quantity: item.quantity,
        unitRetailPrice: Number(item.unit_price),
        leadSource: row.lead_source || undefined,
        referredByClientId: row.referred_by_client_id || undefined,
        referredByName: row.referred_by_name || undefined,
        totalAmount: Number(item.line_total),
        paymentMethod,
        paymentMethods: paymentMethods.length ? paymentMethods : undefined,
        paymentBreakdown,
        status: (row.status as Sale['status']) || 'pending',
        createdAt: row.created_at,
        episodeKey: 'live-booking',
        contractAmount:
          row.contract_amount != null && Number.isFinite(Number(row.contract_amount))
            ? Number(row.contract_amount)
            : undefined,
        sessionsTotal:
          item.sessions_total != null && Number.isFinite(Number(item.sessions_total))
            ? Number(item.sessions_total)
            : undefined,
        sessionsCompleted:
          item.sessions_completed != null && Number.isFinite(Number(item.sessions_completed))
            ? Number(item.sessions_completed)
            : undefined,
      })
    })
  }
  return out
}

/**
 * Header-only select. Nested sale_items/payments embeds time out under branch RLS
 * (Postgres 57014) for franchise clinics with thousands of migration rows.
 * Items + payments are loaded in separate batched queries below.
 */
const REMOTE_SALES_HEADER_SELECT: string =
  'id, client_id, branch_id, staff_name, doctor_name, is_doctors_procedure, doctor_fee_amount, ' +
  'clinic_net_amount, total_amount, status, created_at, ' +
  'invoice_number, payment_type, booking_ref, lead_source, referred_by_name, referred_by_client_id, ' +
  'contract_amount, payment_methods'

/** Single-client profile fetch can still use embeds (small result set). */
const REMOTE_SALES_CLIENT_SELECT: string =
  'id, client_id, branch_id, staff_name, doctor_name, is_doctors_procedure, doctor_fee_amount, ' +
  'clinic_net_amount, total_amount, status, created_at, ' +
  'invoice_number, payment_type, booking_ref, lead_source, referred_by_name, referred_by_client_id, ' +
  'contract_amount, payment_methods, ' +
  'sale_items ( id, name, quantity, unit_price, line_total, item_type, sku, sessions_total, sessions_completed ), ' +
  'payments ( payment_method, payment_status, payment_amount ), ' +
  'clients!client_id ( full_name ), ' +
  'branches!branch_id ( name )'

type RemoteSaleItem = NonNullable<RemoteSaleRow['sale_items']>[number]
type RemotePayment = NonNullable<RemoteSaleRow['payments']>[number]

/** Keep Rest `in.(uuid,…)` batches small — large lists + RLS caused 57014 in production logs. */
export const SALE_PAYMENTS_CHUNK_SIZE = 25

const SALE_HYDRATE_HEADER_BATCH = 60

async function fetchSaleItemsBySaleIds(
  saleIds: string[],
): Promise<Map<string, RemoteSaleItem[]>> {
  const out = new Map<string, RemoteSaleItem[]>()
  if (!supabase || !saleIds.length) return out
  const chunkSize = SALE_PAYMENTS_CHUNK_SIZE
  for (let i = 0; i < saleIds.length; i += chunkSize) {
    const chunk = saleIds.slice(i, i + chunkSize)
    const { data, error } = await supabase
      .from('sale_items')
      .select(
        'id, sale_id, name, quantity, unit_price, line_total, item_type, sku, sessions_total, sessions_completed',
      )
      .in('sale_id', chunk)
    if (error) {
      console.warn('[sales] sale_items batch failed', error.message)
      continue
    }
    for (const row of (data ?? []) as Array<RemoteSaleItem & { sale_id: string }>) {
      const list = out.get(row.sale_id) ?? []
      list.push(row)
      out.set(row.sale_id, list)
    }
  }
  return out
}

async function fetchPaymentsBySaleIds(
  saleIds: string[],
): Promise<Map<string, RemotePayment[]>> {
  const out = new Map<string, RemotePayment[]>()
  if (!supabase || !saleIds.length) return out
  const chunkSize = SALE_PAYMENTS_CHUNK_SIZE
  for (let i = 0; i < saleIds.length; i += chunkSize) {
    const chunk = saleIds.slice(i, i + chunkSize)
    const { data, error } = await supabase
      .from('payments')
      .select('sale_id, payment_method, payment_status, payment_amount')
      .in('sale_id', chunk)
    if (error) {
      console.warn('[sales] payments batch failed', error.message)
      continue
    }
    for (const row of (data ?? []) as Array<RemotePayment & { sale_id: string }>) {
      const list = out.get(row.sale_id) ?? []
      list.push({
        payment_method: row.payment_method,
        payment_status: row.payment_status,
        payment_amount: row.payment_amount,
      })
      out.set(row.sale_id, list)
    }
  }
  return out
}

async function fetchClientNamesByIds(clientIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!supabase || !clientIds.length) return out
  const unique = [...new Set(clientIds.filter(Boolean))]
  const chunkSize = 80
  for (let i = 0; i < unique.length; i += chunkSize) {
    const chunk = unique.slice(i, i + chunkSize)
    const { data, error } = await supabase.from('clients').select('id, full_name').in('id', chunk)
    if (error) {
      console.warn('[sales] clients batch failed', error.message)
      continue
    }
    for (const row of (data ?? []) as Array<{ id: string; full_name: string }>) {
      if (row.full_name) out.set(row.id, row.full_name)
    }
  }
  return out
}

function mergeRemoteSaleLines(mapped: Sale[]) {
  if (!mapped.length) return
  const byId = new Map(remoteLiveSales.map((s) => [s.id, s]))
  for (const row of mapped) byId.set(row.id, row)
  remoteLiveSales = [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  emitChange()
}

type SaleHeaderRow = Omit<RemoteSaleRow, 'sale_items' | 'payments' | 'clients' | 'branches'>

async function hydrateSaleHeaders(headers: SaleHeaderRow[]): Promise<Sale[]> {
  if (!headers.length) return []
  const mapped: Sale[] = []
  for (let i = 0; i < headers.length; i += SALE_HYDRATE_HEADER_BATCH) {
    const slice = headers.slice(i, i + SALE_HYDRATE_HEADER_BATCH)
    const saleIds = slice.map((h) => h.id)
    const clientIds = slice
      .map((h) => h.client_id)
      .filter((id): id is string => Boolean(id))
    const [itemsBySale, paysBySale, clientNames] = await Promise.all([
      fetchSaleItemsBySaleIds(saleIds),
      fetchPaymentsBySaleIds(saleIds),
      fetchClientNamesByIds(clientIds),
    ])
    const all: RemoteSaleRow[] = slice.map((h) => ({
      ...h,
      sale_items: itemsBySale.get(h.id) ?? null,
      payments: paysBySale.get(h.id) ?? null,
      clients:
        h.client_id && clientNames.has(h.client_id)
          ? { full_name: clientNames.get(h.client_id)! }
          : null,
      branches: null,
    }))
    mapped.push(...mapRemoteSales(all))
  }
  return mapped
}

/**
 * Fast Franchise Sales path: date-scoped ops rows only (skips Migration history).
 * Bacoor has ~3k migration rows — loading those for this page was causing multi-minute waits.
 */
export async function fetchOpsSalesForRange(options: {
  branchId?: string
  from: string
  to: string
}): Promise<Sale[]> {
  if (!isSupabaseConfigured || !supabase) return []
  const fromDay = options.from.slice(0, 10)
  const toDay = options.to.slice(0, 10)
  if (!fromDay || !toDay) return []

  // Inclusive end date → next calendar day (UTC date string compare on timestamptz)
  const toExclusive = (() => {
    const d = new Date(`${toDay}T00:00:00+08:00`)
    d.setDate(d.getDate() + 1)
    return d.toISOString()
  })()
  const fromInclusive = `${fromDay}T00:00:00+08:00`

  const pageSize = 500
  const headers: SaleHeaderRow[] = []
  for (let from = 0; from < 10000; from += pageSize) {
    const to = from + pageSize - 1
    let query = supabase
      .from('sales')
      .select(REMOTE_SALES_HEADER_SELECT)
      .gte('created_at', fromInclusive)
      .lt('created_at', toExclusive)
      .or('lead_source.is.null,lead_source.neq.Migration')
      .order('created_at', { ascending: false })
      .range(from, to)
    if (options.branchId) {
      query = query.eq('branch_id', options.branchId)
    }

    const { data, error } = await query
    if (error) {
      console.error('[sales] ops range fetch failed', error.message)
      return []
    }
    if (!data?.length) break
    headers.push(...(data as unknown as SaleHeaderRow[]))
    if (data.length < pageSize) break
  }

  return hydrateSaleHeaders(headers)
}

/** Manila calendar YYYY-MM-DD */
function manilaDateKey(d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d)
}

/**
 * Lean clinic ops load (excludes Migration). Use on Franchise Sales / Customer List
 * instead of pulling thousands of migration installment headers.
 */
export async function ensureBranchOpsSales(options?: {
  branchId?: string
  /** Inclusive from date YYYY-MM-DD (default: first day of current Manila month) */
  from?: string
  /** Inclusive to date YYYY-MM-DD (default: today Manila) */
  to?: string
  /** When true, also upsert client stubs from these sales into the registry */
  syncClients?: boolean
}): Promise<Sale[]> {
  const to = options?.to || manilaDateKey()
  const from = options?.from || `${to.slice(0, 8)}01`
  const rows = await fetchOpsSalesForRange({
    branchId: options?.branchId,
    from,
    to,
  })
  if (rows.length) {
    mergeRemoteSaleLines(rows)
    loaded = true
    if (options?.syncClients !== false) {
      syncClientsFromSalesRegistry()
    }
    emitChange()
  }
  return rows
}

/**
 * @deprecated Use {@link ensureBranchOpsSales}. Full-branch fetch included Migration
 * history and froze the UI — this now delegates to ops-only (no Migration, no JSON dump).
 */
export async function ensureBranchRemoteSales(branchId: string): Promise<number> {
  if (!isSupabaseConfigured || !branchId) return 0
  const to = manilaDateKey()
  const rows = await ensureBranchOpsSales({
    branchId,
    from: '2025-09-01',
    to,
    syncClients: false,
  })
  return rows.length
}

async function lookupClientIdByName(clientName?: string): Promise<string | null> {
  if (!supabase || !clientName?.trim()) return null
  const { data } = await supabase
    .from('clients')
    .select('id, full_name')
    .ilike('full_name', clientName.trim())
    .limit(8)
  const needle = clientName.trim().toLowerCase()
  const match = (data as { id: string; full_name: string }[] | null)?.find(
    (r) => r.full_name.trim().toLowerCase() === needle,
  )
  return match?.id ?? null
}

async function fetchSalesRowsForClientId(clientId: string): Promise<Sale[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('sales')
    .select(REMOTE_SALES_CLIENT_SELECT)
    .eq('client_id', clientId)
    .order('created_at', { ascending: false })
    .limit(1000)

  if (!error) {
    return mapRemoteSales((data as unknown as RemoteSaleRow[] | null) ?? [])
  }

  console.warn('[sales] client embed fetch failed, using header path', error.message)
  const { data: headers, error: hErr } = await supabase
    .from('sales')
    .select(REMOTE_SALES_HEADER_SELECT)
    .eq('client_id', clientId)
    .order('created_at', { ascending: false })
    .limit(1000)
  if (hErr || !headers?.length) {
    console.error('[sales] client fetch failed', hErr?.message || error.message)
    return []
  }
  const ids = (headers as unknown as Array<{ id: string }>).map((h) => h.id)
  const [itemsBySale, paysBySale] = await Promise.all([
    fetchSaleItemsBySaleIds(ids),
    fetchPaymentsBySaleIds(ids),
  ])
  const rows: RemoteSaleRow[] = (
    headers as unknown as Array<
      Omit<RemoteSaleRow, 'sale_items' | 'payments' | 'clients' | 'branches'>
    >
  ).map((h) => ({
    ...h,
    sale_items: itemsBySale.get(h.id) ?? null,
    payments: paysBySale.get(h.id) ?? null,
    clients: null,
    branches: null,
  }))
  return mapRemoteSales(rows)
}

/** Ensure one client's Supabase sales are in the in-memory registry (profile tabs). */
export async function ensureClientRemoteSales(
  clientId: string,
  clientName?: string,
): Promise<{ count: number; resolvedClientId: string | null }> {
  if (!isSupabaseConfigured || !supabase || !clientId) {
    return { count: 0, resolvedClientId: null }
  }

  let resolvedId = isUuid(clientId) ? clientId : await lookupClientIdByName(clientName)
  if (!resolvedId) return { count: 0, resolvedClientId: null }

  let mapped = await fetchSalesRowsForClientId(resolvedId)
  // UUID on the profile may not match sales.client_id — retry by name
  if (!mapped.length && clientName) {
    const byName = await lookupClientIdByName(clientName)
    if (byName && byName !== resolvedId) {
      resolvedId = byName
      mapped = await fetchSalesRowsForClientId(resolvedId)
    }
  }
  if (!mapped.length) return { count: 0, resolvedClientId: resolvedId }

  // Keep DB client_id so a later full remote refresh still matches this profile
  const named = mapped.map((s) => ({
    ...s,
    clientId: resolvedId,
    clientName:
      clientName && (s.clientName === 'Client' || !s.clientName) ? clientName : s.clientName,
  }))
  mergeRemoteSaleLines(named)

  // Point local registry at the sales client_id when the URL/local id differed
  if (resolvedId !== clientId) {
    const local = getClientById(clientId) || getClients().find(
      (c) =>
        !!clientName &&
        c.fullName.trim().toLowerCase() === clientName.trim().toLowerCase(),
    )
    if (local) {
      saveClient({ ...local, id: resolvedId })
    }
  }

  return { count: named.length, resolvedClientId: resolvedId }
}

/**
 * Apply a remote sales snapshot. Never replace a non-empty cache with [] —
 * an unauthenticated / pre-login fetch returns empty and would wipe profile lines.
 */
/**
 * One-shot warm cache for booking / analytics pages.
 * Never loads the old XLSX JSON dump or Migration history.
 * After first load, later callers return immediately (no re-download on every page).
 */
/** Default warm-cache window for booking / commissions (Manila calendar days). */
export const OPS_SALES_LOOKBACK_DAYS = 45

/** Dashboard warm-cache only — fewer sales/payments batches under load. */
export const DASHBOARD_SALES_LOOKBACK_DAYS = 30

/** Shared across tabs — skip duplicate ops sales download when many dashboards are open. */
const OPS_SALES_PRELOAD_THROTTLE_MS = 5 * 60_000

export async function preloadSalesData(options?: {
  branchId?: string
  /** @deprecated JSON dump removed — ignored */
  skipImported?: boolean
  /** Re-download when branch scope changes or after checkout */
  force?: boolean
  /** Manila lookback when `from` is omitted (default {@link OPS_SALES_LOOKBACK_DAYS}). */
  lookbackDays?: number
  from?: string
  to?: string
}): Promise<void> {
  const from =
    options?.from ??
    daysAgoManila(options?.lookbackDays ?? OPS_SALES_LOOKBACK_DAYS)
  return refreshOpsSales({
    branchId: options?.branchId?.trim() || undefined,
    force: options?.force,
    from,
    to: options?.to,
  })
}

/**
 * Single Supabase refresh for ops sales (Booking, commissions, reports using getSales).
 * Re-fetches when branch scope changes or when `force` is set.
 */
export async function refreshOpsSales(options?: {
  branchId?: string
  from?: string
  to?: string
  force?: boolean
}): Promise<void> {
  const branchId = options?.branchId?.trim() || undefined
  const scopeChanged = cacheScopeBranchId !== branchId
  if (loaded && !options?.force && !scopeChanged) {
    if (loadPromise) await loadPromise
    return
  }
  if (scopeChanged || options?.force) {
    if (scopeChanged) remoteLiveSales = []
    resetSalesCache()
    cacheScopeBranchId = branchId
  }
  if (loadPromise) {
    await loadPromise
    if (loaded && !options?.force) return
  }

  loadPromise = (async () => {
    importedSales = []
    if (!isSupabaseConfigured) {
      loaded = true
      cacheScopeBranchId = branchId
      emitChange()
      return
    }
    const throttleKey = `ops-sales:${branchId || 'all'}`
    if (!options?.force && shouldThrottleSupabaseOp(throttleKey, OPS_SALES_PRELOAD_THROTTLE_MS)) {
      loaded = true
      cacheScopeBranchId = branchId
      return
    }
    markSupabaseOp(throttleKey)
    try {
      const to = options?.to || manilaDateKey()
      const from = options?.from || daysAgoManila(90)
      await ensureBranchOpsSales({
        branchId,
        from,
        to,
        syncClients: false,
      })
    } catch (err) {
      console.error('[sales] ops preload failed', err)
    }
    loaded = true
    cacheScopeBranchId = branchId
    emitChange()
  })()

  return loadPromise
}

/** YYYY-MM-DD N calendar days before today (Manila). */
function daysAgoManila(days: number): string {
  const parts = manilaDateKey().split('-').map(Number)
  const d = new Date(Date.UTC(parts[0]!, parts[1]! - 1, parts[2]!))
  d.setUTCDate(d.getUTCDate() - days)
  return d.toISOString().slice(0, 10)
}

/** Re-fetch remote sales after login (bootstrap often runs before a JWT exists). */
export async function refreshRemoteSalesAfterAuth(branchId?: string): Promise<void> {
  if (!isSupabaseConfigured) return
  resetSalesCache()
  await refreshOpsSales({ branchId, force: true })
}

export function isSalesDataLoaded(): boolean {
  return loaded
}

export function getImportedSales(): Sale[] {
  return importedSales
}

/** All sales: local extras + remote booking sales + imported JSON */
export function getSales(): Sale[] {
  return mergeSales()
}

export function subscribeSalesData(listener: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === EXTRA_KEY) listener()
  }
  window.addEventListener(CHANGE, listener)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(CHANGE, listener)
    window.removeEventListener('storage', onStorage)
  }
}

/** Future: booking checkout appends here and recomputes client profile */
export function appendExtraSale(sale: Sale): void {
  if (opsUseSupabaseOnly() && (isRemoteLineId(sale.id) || isUuid(sale.id.split(':')[0] || ''))) {
    mergeRemoteSaleLines([sale])
    return
  }
  const key = bookingMatchKey(sale)
  let extra = readExtraSales().filter((s) => s.id !== sale.id)
  if (isRemoteLineId(sale.id) || isUuid(sale.id.split(':')[0] || '')) {
    extra = extra.filter(
      (s) => !(s.id.startsWith('sale-live-') && bookingMatchKey(s) === key),
    )
  }
  extra.unshift(sale)
  safeLocalSetItem(EXTRA_KEY, JSON.stringify(extra.slice(0, 80)))
  emitChange()
}

export function deleteExtraSale(id: string): void {
  const next = readExtraSales().filter((s) => s.id !== id)
  safeLocalSetItem(EXTRA_KEY, JSON.stringify(next.slice(0, 80)))
  remoteLiveSales = remoteLiveSales.filter((s) => s.id !== id)
  emitChange()
}

function bookingMatchKey(sale: Sale): string {
  return sale.bookingRef || sale.invoiceNumber || sale.id
}

/** Extract sales.id UUIDs from live line ids (`{saleUuid}:{itemId}`). */
function saleHeaderIdsForBooking(bookingKey: string): string[] {
  const ids = new Set<string>()
  for (const s of getSales()) {
    if (bookingMatchKey(s) !== bookingKey) continue
    const head = s.id.includes(':') ? s.id.slice(0, s.id.indexOf(':')) : s.id
    if (isUuid(head)) ids.add(head)
  }
  return [...ids]
}

function clearLocalBooking(bookingKey: string) {
  const next = readExtraSales().filter((s) => bookingMatchKey(s) !== bookingKey)
  safeLocalSetItem(EXTRA_KEY, JSON.stringify(next.slice(0, 80)))
  remoteLiveSales = remoteLiveSales.filter((s) => bookingMatchKey(s) !== bookingKey)
  emitChange()
}

/**
 * Remove a whole booking group (same invoice / bookingRef) from live extras + Supabase.
 * Deletes payments first so DBs without ON DELETE CASCADE still succeed.
 */
export async function deleteExtraSalesByBooking(bookingKey: string): Promise<void> {
  const headerIds = saleHeaderIdsForBooking(bookingKey)

  if (isSupabaseConfigured && supabase) {
    if (headerIds.length > 0) {
      await Promise.all(headerIds.map((id) => reverseSaleStock(id)))
      const { error: payErr } = await supabase.from('payments').delete().in('sale_id', headerIds)
      if (payErr) {
        console.error('[sales] delete payments failed', payErr.message)
      }

      const { error: commissionErr } = await supabase
        .from('commissions')
        .delete()
        .in('source_sale_id', headerIds)
      if (commissionErr && !/does not exist|schema cache/i.test(commissionErr.message)) {
        console.error('[sales] delete commissions failed', commissionErr.message)
      }

      const { error: saleErr } = await supabase.from('sales').delete().in('id', headerIds)
      if (saleErr) {
        throw new Error(saleErr.message || 'Could not delete booking from database')
      }
    } else {
      // Fallback when line ids are local-only (`sale-live-…`) but rows exist remotely
      const safe = bookingKey.replace(/"/g, '')
      const { data: remoteRows, error: findErr } = await supabase
        .from('sales')
        .select('id')
        .or(`booking_ref.eq."${safe}",invoice_number.eq."${safe}"`)
      if (findErr) {
        throw new Error(findErr.message || 'Could not find booking in database')
      }
      const foundIds = (remoteRows ?? []).map((r) => r.id as string).filter(Boolean)
      if (foundIds.length) {
        await Promise.all(foundIds.map((id) => reverseSaleStock(id)))
        await supabase.from('payments').delete().in('sale_id', foundIds)
        const { error: saleErr } = await supabase.from('sales').delete().in('id', foundIds)
        if (saleErr) {
          throw new Error(saleErr.message || 'Could not delete booking from database')
        }
      }
    }
  }

  clearLocalBooking(bookingKey)
}

export type BookingPaymentSplit = {
  paymentMethod: PaymentMethod
  paymentAmount: number
}

/**
 * Persist one checkout cart as a single sale header + line items in Supabase,
 * and keep local/UI Sale rows for Today's Booking.
 * Optional paymentSplits writes one payments row per processor (Split Payment).
 */
async function loadExistingCheckoutByInvoice(invoiceNumber: string): Promise<Sale[] | null> {
  if (!supabase || !invoiceNumber) return null
  const { data, error } = await supabase
    .from('sales')
    .select(REMOTE_SALES_HEADER_SELECT)
    .eq('invoice_number', invoiceNumber)
    .maybeSingle()
  if (error || !data) return null
  const mapped = await hydrateSaleHeaders([data as unknown as SaleHeaderRow])
  if (!mapped.length) return null
  for (const sale of mapped) {
    appendExtraSale(sale)
  }
  mergeRemoteSaleLines(mapped)
  emitChange()
  return mapped
}

export async function recordBookingCheckout(
  lines: Array<Omit<Sale, 'id'>>,
  opts?: { paymentSplits?: BookingPaymentSplit[] },
): Promise<Sale[]> {
  if (!lines.length) return []

  const head = lines[0]!
  const createdAt = head.createdAt || new Date().toISOString()
  const totalAmount = lines.reduce((sum, l) => sum + (l.totalAmount || 0), 0)
  const invoiceNumber = (head.invoiceNumber || head.bookingRef || '').trim()

  let persisted: Sale[] = lines.map((line, index) => ({
    ...line,
    id: `sale-live-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt,
    episodeKey: 'live-booking',
  }))

  if (isSupabaseConfigured && supabase) {
    try {
      await requireSupabaseSession()
    } catch (err) {
      throw new Error(mapBookingAuthError(err instanceof Error ? err.message : 'Not signed in'))
    }

    const branchId = head.branchId?.trim() ?? ''
    if (!isUuid(branchId)) {
      throw new Error(
        'Branch is not linked to the database. Pick San Mateo, Cainta, Pasig, or another clinic branch and try again.',
      )
    }
    if (!isUuid(head.clientId)) {
      throw new Error('Customer is not linked to the database. Re-select the patient and try again.')
    }

    // Idempotent retry: same invoice already saved → return existing rows (no double sale).
    if (invoiceNumber) {
      const existing = await loadExistingCheckoutByInvoice(invoiceNumber)
      if (existing?.length) return existing
    }

    const saleId = crypto.randomUUID()
    const contractAmount =
      head.contractAmount != null && Number.isFinite(Number(head.contractAmount))
        ? Number(head.contractAmount)
        : null

    const isDoctorsProcedure = Boolean(head.isDoctorsProcedure)
    const doctorFeeAmount =
      isDoctorsProcedure && head.doctorFeeAmount != null && Number.isFinite(Number(head.doctorFeeAmount))
        ? Number(head.doctorFeeAmount)
        : 0
    const clinicNetAmount =
      isDoctorsProcedure && head.clinicNetAmount != null && Number.isFinite(Number(head.clinicNetAmount))
        ? Number(head.clinicNetAmount)
        : isDoctorsProcedure
          ? resolveDoctorProcedureSplit({
              serviceTotal: totalAmount,
              doctorName: head.doctorName,
            }).clinicNetAmount
          : null

    const rawSplits = (opts?.paymentSplits ?? []).filter(
      (s) => s.paymentAmount > 0 && s.paymentMethod,
    )
    const tenderRows =
      rawSplits.length > 0
        ? rawSplits
        : [
            {
              paymentMethod: head.paymentMethod as PaymentMethod,
              paymentAmount: totalAmount,
            },
          ]
    const paymentMethodsStored = [
      ...new Set(
        tenderRows
          .map((s) => normalizePaymentMethod(s.paymentMethod) || s.paymentMethod)
          .filter(Boolean),
      ),
    ] as string[]

    const { error: saleError } = await supabase.from('sales').insert({
      id: saleId,
      client_id: head.clientId,
      branch_id: branchId,
      // Access-user / kiosk ids are not public.staff rows — store name only
      staff_id: null,
      staff_name: head.staffName ?? null,
      doctor_id: null,
      doctor_name: isDoctorsProcedure ? (head.doctorName ?? null) : null,
      is_doctors_procedure: isDoctorsProcedure,
      doctor_fee_amount: doctorFeeAmount,
      clinic_net_amount: clinicNetAmount,
      subtotal: totalAmount,
      discount: 0,
      tax: 0,
      total_amount: totalAmount,
      status: head.status,
      invoice_number: head.invoiceNumber,
      payment_type: head.paymentType ?? 'Full Payment',
      booking_ref: head.bookingRef ?? head.invoiceNumber,
      lead_source: head.leadSource ?? null,
      referred_by_client_id: null,
      referred_by_name: head.referredByName ?? null,
      contract_amount: contractAmount,
      payment_methods: paymentMethodsStored.length ? paymentMethodsStored : null,
      created_at: createdAt,
    })

    if (saleError) {
      const msg = saleError.message || ''
      if (invoiceNumber && /duplicate|unique|invoice/i.test(msg)) {
        const existing = await loadExistingCheckoutByInvoice(invoiceNumber)
        if (existing?.length) return existing
      }
      throw new Error(saleError.message || 'Could not save sale')
    }

    const itemRows = lines.map((line) => ({
      sale_id: saleId,
      item_type: line.itemType || 'service',
      item_id: null,
      catalog_ref: line.catalogId ?? null,
      name: line.treatmentOrPackage,
      quantity: line.quantity ?? 1,
      unit_price: line.unitRetailPrice ?? line.totalAmount,
      discount: 0,
      line_total: line.totalAmount,
      sku: line.sku ?? null,
      unit_cost: line.unitBaseCost ?? 0,
      sessions_total:
        line.sessionsTotal != null && Number.isFinite(Number(line.sessionsTotal))
          ? Number(line.sessionsTotal)
          : null,
      sessions_completed:
        line.sessionsCompleted != null && Number.isFinite(Number(line.sessionsCompleted))
          ? Number(line.sessionsCompleted)
          : null,
    }))

    const itemSelect =
      'id, name, quantity, unit_price, line_total, item_type, sku, sessions_total, sessions_completed'
    let { data: insertedItems, error: itemError } = await supabase
      .from('sale_items')
      .insert(itemRows)
      .select(itemSelect)

    if (itemError && /catalog_ref|schema cache|column/i.test(itemError.message)) {
      const withoutCatalog = itemRows.map(({ catalog_ref: _catalogRef, ...row }) => row)
      const retry = await supabase.from('sale_items').insert(withoutCatalog).select(itemSelect)
      insertedItems = retry.data
      itemError = retry.error
    }

    if (itemError) {
      throw new Error(itemError.message || 'Could not save sale items')
    }

    const paymentRows = tenderRows.map((s) => ({
      sale_id: saleId,
      provider: 'pos' as const,
      payment_method: s.paymentMethod,
      payment_status: head.status === 'paid' ? 'paid' : 'pending',
      payment_amount: s.paymentAmount,
      payment_date: createdAt,
    }))

    const { error: payError } = await supabase.from('payments').insert(paymentRows)

    if (payError) {
      await supabase.from('sale_items').delete().eq('sale_id', saleId)
      await supabase.from('sales').delete().eq('id', saleId)
      throw new Error(payError.message || 'Could not save payment — order was not completed')
    }

    await applySaleStock(saleId)

    const splitMethods = paymentMethodsStored as PaymentMethod[]
    const methodsForSale = splitMethods.length ? splitMethods : undefined
    const breakdownForSale: Sale['paymentBreakdown'] = paymentRows
      .map((row) => {
        const method = normalizePaymentMethod(row.payment_method)
        if (!method) return null
        return {
          method,
          amount: Number(row.payment_amount) || 0,
          status: row.payment_status,
        }
      })
      .filter(Boolean) as Sale['paymentBreakdown']

    persisted = (insertedItems ?? itemRows).map((item, index) => {
      const line = lines[index]!
      const itemType =
        (item as { item_type?: string }).item_type === 'package' ||
        (item as { item_type?: string }).item_type === 'product' ||
        (item as { item_type?: string }).item_type === 'service'
          ? ((item as { item_type: string }).item_type as Sale['itemType'])
          : line.itemType
      const itemId = (item as { id?: string }).id || String(index)
      return {
        ...line,
        id: `${saleId}:${itemId}`,
        createdAt,
        episodeKey: 'live-booking' as const,
        itemType,
        paymentMethod: methodsForSale?.[0] || line.paymentMethod,
        paymentMethods: methodsForSale,
        paymentBreakdown: breakdownForSale,
      }
    })

    mergeRemoteSaleLines(persisted)
    const day = manilaDateKey()
    await refreshOpsSales({ branchId, from: day, to: day, force: true })
  } else {
    const localSplits = (opts?.paymentSplits ?? []).filter(
      (s) => s.paymentAmount > 0 && s.paymentMethod,
    )
    const localBreakdown: Sale['paymentBreakdown'] =
      localSplits.length > 0
        ? localSplits.map((s) => ({
            method: (normalizePaymentMethod(s.paymentMethod) || s.paymentMethod) as PaymentMethod,
            amount: Number(s.paymentAmount) || 0,
            status: head.status === 'paid' ? 'paid' : 'pending',
          }))
        : [
            {
              method: head.paymentMethod,
              amount: totalAmount,
              status: head.status === 'paid' ? 'paid' : 'pending',
            },
          ]
    persisted = persisted.map((sale) => ({
      ...sale,
      paymentBreakdown: localBreakdown,
    }))
    for (const sale of persisted) appendExtraSale(sale)
  }

  const all = mergeSales()
  touchClientFromSale(persisted[0]!, all)
  syncClientsFromSalesRegistry()
  emitChange()

  const saleHead = persisted[0]!
  const serviceSummary = persisted
    .map((s) => s.treatmentOrPackage)
    .filter(Boolean)
    .join(', ')
  const total = persisted.reduce((sum, s) => sum + (s.totalAmount || 0), 0)
  void import('@/services/clientService')
    .then(({ getClientById }) => {
      const client = getClientById(saleHead.clientId)
      return import('@/services/marketingLeadService').then(({ syncHandoffOnSale }) =>
        syncHandoffOnSale({
          clientId: saleHead.clientId,
          fullName: saleHead.clientName || client?.fullName || '',
          phone: client?.phone || '',
          saleAmount: total,
          serviceSummary,
          branchId: saleHead.branchId,
        }),
      )
    })
    .catch(() => undefined)

  return persisted
}

/** @deprecated prefer recordBookingCheckout for multi-line carts */
export async function recordSaleFromBooking(saleInput: Omit<Sale, 'id'>): Promise<Sale> {
  const [sale] = await recordBookingCheckout([saleInput])
  return sale!
}

/**
 * Mark one availed session as used (Session History → USE).
 * `saleLineId` is `{saleUuid}:{saleItemUuid}` from mapped sales.
 */
export async function recordSessionUse(saleLineId: string): Promise<Sale | null> {
  const sep = saleLineId.indexOf(':')
  if (sep <= 0) throw new Error('Invalid sale line for session use')
  const saleId = saleLineId.slice(0, sep)
  const itemId = saleLineId.slice(sep + 1)
  if (!isUuid(saleId) || !isUuid(itemId)) {
    throw new Error('This entitlement is not linked to the database yet')
  }

  const existing = getSales().find((s) => s.id === saleLineId)
  const total = Math.max(1, Number(existing?.sessionsTotal) || 1)
  const completed = Math.max(0, Number(existing?.sessionsCompleted) || 0)
  if (completed >= total) {
    throw new Error('All sessions for this service are already used')
  }
  const nextCompleted = completed + 1

  if (isSupabaseConfigured && supabase) {
    try {
      await requireSupabaseSession()
    } catch (err) {
      throw new Error(mapBookingAuthError(err instanceof Error ? err.message : 'Not signed in'))
    }
    const { error } = await supabase
      .from('sale_items')
      .update({ sessions_completed: nextCompleted })
      .eq('id', itemId)
      .eq('sale_id', saleId)
    if (error) throw new Error(error.message || 'Could not update session')
  }

  const patch = (s: Sale): Sale =>
    s.id === saleLineId
      ? { ...s, sessionsCompleted: nextCompleted, sessionsTotal: total }
      : s

  remoteLiveSales = remoteLiveSales.map(patch)
  const extras = readExtraSales().map(patch)
  safeLocalSetItem(EXTRA_KEY, JSON.stringify(extras.slice(0, 80)))
  if (existing && !remoteLiveSales.some((s) => s.id === saleLineId)) {
    remoteLiveSales = [patch(existing), ...remoteLiveSales]
  }
  emitChange()
  return getSales().find((s) => s.id === saleLineId) ?? null
}

export type TodayBookingRow = {
  bookingKey: string
  bookingId: string
  /** Full invoice / booking ref (same on every device). */
  invoiceRef: string
  patientName: string
  clientId: string
  services: string
  products: string
  staffName: string
  dateIso: string
  status: string
  /** Commission / clinic sales base — clinic net when doctor's procedure */
  payment: number
  /** Gross cash collected (100% of order lines) */
  grossPayment?: number
  isDoctorsProcedure?: boolean
  doctorName?: string
  doctorFeeAmount?: number
  paymentType: string
  paymentMethod: string
  branchId: string
  branchName: string
  saleIds: string[]
  isLive: boolean
}

export type DoctorFeeRow = {
  saleId: string
  bookingRef: string
  invoiceNumber: string
  clientId: string
  clientName: string
  doctorName: string
  branchId: string
  branchName: string
  serviceTotal: number
  doctorFeeAmount: number
  clinicNetAmount: number
  status: string
  createdAt: string
  staffName?: string
}

function shortBookingIdFromRef(ref: string): string {
  // Old-platform imports keep the original booking number: "FR02-578", "FR02-578-I1080".
  const legacy = ref.match(/^[A-Z]{2}\d{2}-(\d+)(?:-I\d+)?$/)
  if (legacy) return legacy[1]!
  const digits = ref.replace(/\D/g, '')
  if (digits.length >= 4) return digits.slice(-4)
  return ref.slice(-6).toUpperCase()
}

function shortBookingId(sale: Sale): string {
  return shortBookingIdFromRef(sale.bookingRef || sale.invoiceNumber || sale.id)
}

const isInstallmentPaymentLine = (sale: Pick<Sale, 'paymentType'>) =>
  (sale.paymentType || '').toLowerCase() === 'installment payment'

function paymentTypeShort(raw?: string): string {
  const p = (raw || 'Full Payment').toLowerCase()
  if (p.includes('split')) return 'Split'
  if (p.includes('installment')) return 'Installment'
  if (p.includes('partial')) return 'Partial'
  return 'Full'
}

function paymentMethodLabel(method: Sale['paymentMethod'] | string): string {
  const normalized = normalizePaymentMethod(method) || method
  const map: Record<string, string> = {
    cash: 'CASH',
    credit_card: 'CREDIT CARD',
    debit_card: 'DEBIT CARD',
    qr_ph: 'QRPH',
    owners_account: 'OWNERS ACCOUNT',
    gcash: 'GCASH',
    paymaya: 'PAYMAYA',
    paymongo: 'QRPH',
    bank_transfer: 'BANK TRANSFER',
    other: 'OTHER',
  }
  return map[normalized] || String(normalized).toUpperCase().replace(/_/g, ' ')
}

export function paymentMethodsDisplay(sale: Sale): string {
  const methods = resolveSalePaymentMethods(sale)
  if (!methods.length) return '—'
  return methods.map((m) => paymentMethodLabel(m)).join(' + ')
}

function resolveBookingPaymentDisplay(lines: Sale[]): string {
  for (const sale of lines) {
    const label = paymentMethodsDisplay(sale)
    if (label !== '—') return label
  }
  return '—'
}

function formatServiceLine(sale: Sale): string {
  const name = sale.treatmentOrPackage || 'Item'
  if (sale.itemType === 'package') return `Package: ${name}`
  if (sale.itemType === 'service') return `Service: ${name}`
  return name
}

function localDateKey(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function isLiveSale(sale: Sale): boolean {
  return (
    sale.episodeKey === 'live-booking' ||
    sale.id.startsWith('sale-live-') ||
    /^[0-9a-f-]{36}:/i.test(sale.id)
  )
}

/** Group sales into booking rows (invoice / bookingRef). Optional day filter YYYY-MM-DD. */
export function getBookingRows(opts?: {
  dateKey?: string
  branchId?: string
}): TodayBookingRow[] {
  const sales = getSales().filter((s) => {
    if (opts?.branchId && s.branchId !== opts.branchId) return false
    if (opts?.dateKey && localDateKey(s.createdAt) !== opts.dateKey) return false
    return true
  })

  const groups = new Map<string, Sale[]>()
  for (const s of sales) {
    const key = s.bookingRef || s.invoiceNumber || s.id
    const list = groups.get(key) ?? []
    list.push(s)
    groups.set(key, list)
  }

  const rows: TodayBookingRow[] = []
  for (const [bookingKey, lines] of groups) {
    const remoteOnly = lines.filter((l) => isRemoteLineId(l.id))
    const deduped = remoteOnly.length > 0 ? remoteOnly : lines
    const allSorted = [...deduped].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    // Later balance payments stay on the booking but are not part of its booking-day payment.
    const bookingLines = allSorted.filter((l) => !isInstallmentPaymentLine(l))
    const sorted = bookingLines.length ? bookingLines : allSorted
    const head = sorted[0]!
    const invoiceRef =
      head.invoiceNumber || head.bookingRef || bookingKey
    const services = sorted
      .filter((l) => l.itemType !== 'product')
      .map(formatServiceLine)
    const products = sorted
      .filter((l) => l.itemType === 'product')
      .map((l) => l.treatmentOrPackage)
    const grossPayment = sorted.reduce((sum, l) => sum + (l.totalAmount || 0), 0)
    const isDoctorsProcedure = Boolean(head.isDoctorsProcedure)
    const split = isDoctorsProcedure
      ? resolveDoctorProcedureSplit({
          serviceTotal: grossPayment,
          doctorName: head.doctorName,
          storedFee: head.doctorFeeAmount,
          storedNet: head.clinicNetAmount,
        })
      : null
    const clinicNet = split ? split.clinicNetAmount : grossPayment
    const doctorFee = split ? split.doctorFeeAmount : 0
    const paid = sorted.every((l) => l.status === 'paid')
    rows.push({
      bookingKey,
      bookingId: shortBookingId(head),
      invoiceRef,
      patientName: head.clientName,
      clientId: head.clientId,
      services: services.length ? services.join(', ') : 'N/A',
      products: products.length ? products.join(', ') : 'N/A',
      staffName: head.staffName || '—',
      dateIso: head.createdAt,
      status: paid ? 'Paid' : head.status === 'pending' ? 'Pending' : head.status,
      payment: clinicNet,
      grossPayment,
      isDoctorsProcedure,
      doctorName: head.doctorName,
      doctorFeeAmount: doctorFee,
      paymentType: paymentTypeShort(head.paymentType),
      paymentMethod: resolveBookingPaymentDisplay(sorted),
      branchId: head.branchId,
      branchName: head.branchName,
      saleIds: allSorted.map((l) => l.id),
      isLive: allSorted.some(isLiveSale),
    })
  }

  return rows.sort((a, b) => b.dateIso.localeCompare(a.dateIso))
}

type RemoteBookingListRow = {
  booking_key: string
  invoice_ref: string
  client_id: string | null
  client_name: string
  branch_id: string
  branch_name: string | null
  staff_name: string | null
  booked_at: string
  status: string
  gross: number
  clinic_net: number
  payment_type: string | null
  is_doctors_procedure: boolean
  doctor_name: string | null
  sale_ids: string[]
  services: string | null
  products: string | null
  payment_methods: string[] | null
}

/**
 * Server-paginated Booking List (one row per booking, full history).
 * Returns null when the `branch_booking_list` RPC is not deployed yet.
 */
export async function fetchBookingListPage(options: {
  branchId?: string
  search?: string
  limit: number
  offset: number
}): Promise<{ total: number; rows: TodayBookingRow[] } | null> {
  if (!isSupabaseConfigured || !supabase) return null
  const { data, error } = await supabase.rpc('branch_booking_list', {
    p_branch_id: options.branchId || null,
    p_search: options.search?.trim() || null,
    p_limit: options.limit,
    p_offset: options.offset,
  })
  if (error) {
    console.warn('[sales] booking list RPC unavailable', error.message)
    return null
  }
  const result = data as { ok: boolean; error?: string; total: number; rows: RemoteBookingListRow[] }
  if (!result?.ok) throw new Error(result?.error || 'Could not load bookings')

  const rows = result.rows.map((r): TodayBookingRow => {
    const gross = Number(r.gross) || 0
    const clinicNet = Number(r.clinic_net) || 0
    const methods = (r.payment_methods ?? [])
      .map((m) => normalizePaymentMethod(m))
      .filter((m): m is PaymentMethod => Boolean(m) && m !== 'other')
    return {
      bookingKey: r.booking_key,
      bookingId: shortBookingIdFromRef(r.booking_key),
      invoiceRef: r.invoice_ref,
      patientName: r.client_name,
      clientId: r.client_id || '',
      services: r.services || 'N/A',
      products: r.products || 'N/A',
      staffName: r.staff_name || '—',
      dateIso: r.booked_at,
      status: r.status,
      payment: clinicNet,
      grossPayment: gross,
      isDoctorsProcedure: r.is_doctors_procedure,
      doctorName: r.doctor_name || undefined,
      doctorFeeAmount: r.is_doctors_procedure ? Math.max(gross - clinicNet, 0) : 0,
      paymentType: paymentTypeShort(r.payment_type || undefined),
      paymentMethod: methods.length ? [...new Set(methods)].map(paymentMethodLabel).join(' + ') : '—',
      branchId: r.branch_id,
      branchName: r.branch_name || '',
      saleIds: r.sale_ids,
      isLive: true,
    }
  })
  return { total: Number(result.total) || 0, rows }
}

/** Load a booking's sale lines into the cache (Booking Summary for server-paged rows). */
export async function ensureBookingSalesLoaded(saleIds: string[]): Promise<void> {
  if (!isSupabaseConfigured || !supabase) return
  const ids = [...new Set(saleIds.map(saleHeaderId).filter(isUuid))]
  const known = new Set(remoteLiveSales.map((s) => saleHeaderId(s.id)))
  const missing = ids.filter((id) => !known.has(id))
  if (!missing.length) return
  const { data, error } = await supabase
    .from('sales')
    .select(REMOTE_SALES_HEADER_SELECT)
    .in('id', missing)
  if (error) {
    console.warn('[sales] booking lines fetch failed', error.message)
    return
  }
  mergeRemoteSaleLines(await hydrateSaleHeaders((data ?? []) as unknown as SaleHeaderRow[]))
}

/** Sales flagged as doctor's procedure — payouts owed to outsourced doctors. */
export function listDoctorFees(opts?: {
  branchId?: string
  from?: string
  to?: string
  /** When set, only these sale rows are considered (already branch/date filtered). */
  sales?: Sale[]
}): DoctorFeeRow[] {
  const source = opts?.sales ?? getSales()
  const byHeader = new Map<string, Sale[]>()
  for (const s of source) {
    if (!s.isDoctorsProcedure) continue
    if (opts?.branchId && s.branchId !== opts.branchId) continue
    if (!opts?.sales) {
      const day = manilaDateKey(new Date(s.createdAt))
      if (opts?.from && day < opts.from) continue
      if (opts?.to && day > opts.to) continue
    }
    const headerId = saleHeaderId(s.id)
    const list = byHeader.get(headerId) ?? []
    list.push(s)
    byHeader.set(headerId, list)
  }

  const rows: DoctorFeeRow[] = []
  for (const [headerId, lines] of byHeader) {
    const sorted = [...lines].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    const head = sorted[0]!
    const serviceTotal = sorted.reduce((sum, l) => sum + (l.totalAmount || 0), 0)
    const split = resolveDoctorProcedureSplit({
      serviceTotal,
      doctorName: head.doctorName,
      storedFee: head.doctorFeeAmount,
      storedNet: head.clinicNetAmount,
    })
    const doctorFee = split.doctorFeeAmount
    const clinicNet = split.clinicNetAmount
    rows.push({
      saleId: headerId,
      bookingRef: head.bookingRef || head.invoiceNumber || headerId.slice(0, 8),
      invoiceNumber: head.invoiceNumber || head.bookingRef || headerId.slice(0, 8),
      clientId: head.clientId,
      clientName: head.clientName,
      doctorName: head.doctorName?.trim() || '—',
      branchId: head.branchId,
      branchName: head.branchName,
      serviceTotal,
      doctorFeeAmount: doctorFee,
      clinicNetAmount: clinicNet,
      status: head.status,
      createdAt: head.createdAt,
      staffName: head.staffName,
    })
  }

  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export type DoctorCommissionSummaryRow = {
  doctorName: string
  fee: number
  procedures: number
  serviceTotal: number
  ratePercent: number
}

/** Aggregate doctor's-procedure commissions by doctor for dashboard cards. */
export function summarizeDoctorCommissionsByDoctor(sales: Sale[]): {
  totalFee: number
  totalService: number
  byDoctor: DoctorCommissionSummaryRow[]
} {
  const rows = listDoctorFees({ sales })
  const map = new Map<string, DoctorCommissionSummaryRow>()
  for (const row of rows) {
    const key = row.doctorName.trim().toLowerCase() || '—'
    const ratePercent = Math.round(doctorFeeRateForName(row.doctorName) * 100)
    const prev = map.get(key) ?? {
      doctorName: row.doctorName.trim() || '—',
      fee: 0,
      procedures: 0,
      serviceTotal: 0,
      ratePercent,
    }
    prev.fee = roundMoney(prev.fee + row.doctorFeeAmount)
    prev.procedures += 1
    prev.serviceTotal = roundMoney(prev.serviceTotal + row.serviceTotal)
    map.set(key, prev)
  }
  const byDoctor = [...map.values()].sort((a, b) => b.fee - a.fee || a.doctorName.localeCompare(b.doctorName))
  const totalFee = roundMoney(byDoctor.reduce((n, r) => n + r.fee, 0))
  const totalService = roundMoney(byDoctor.reduce((n, r) => n + r.serviceTotal, 0))
  return { totalFee, totalService, byDoctor }
}

/** Gross sale amount (no doctor-fee / clinic-net split). */
export function saleGrossAmount(sale: Pick<Sale, 'totalAmount'>): number {
  return Math.max(0, Number(sale.totalAmount) || 0)
}

/** Hendra's 5% on doctor's-procedure sales where her name (or clinic email) was typed. */
export function listHendraDoctorCommission(opts?: {
  from?: string
  to?: string
  paidOnly?: boolean
}): { rows: DoctorFeeRow[]; serviceTotal: number; commission: number } {
  const rows = listDoctorFees({ from: opts?.from, to: opts?.to }).filter((row) => {
    if (!isHendraDoctorName(row.doctorName)) return false
    if (!opts?.paidOnly) return true
    const status = (row.status || '').toLowerCase()
    return status === 'paid'
  })
  const serviceTotal = roundMoney(rows.reduce((sum, row) => sum + row.serviceTotal, 0))
  const commission = roundMoney(rows.reduce((sum, row) => sum + row.doctorFeeAmount, 0))
  return { rows, serviceTotal, commission }
}

/** Line items belonging to one booking (invoice / bookingRef). */
export function getSalesForBooking(bookingKey: string): Sale[] {
  return getSales()
    .filter((s) => (s.bookingRef || s.invoiceNumber || s.id) === bookingKey)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export function todayDateKey(d = new Date()): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}
