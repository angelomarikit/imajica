/**
 * Cash on Branch — canonical clinic physical drawer (source of truth for UI).
 *
 * RPCs: branch_cash_on_branch_state / _ledger / _transactions.
 * Table: branch_cash_register_days (rebuilt from payments, expenses, doctor fees, deductions).
 *
 * Legacy Cash on Hand (`branch_cash_on_hand_state`, `cash_till_days`) is not used by the app anymore.
 * Legacy `cash_drawer_days.manual_deducted` is still read as remittance input (see migration 20261223000052).
 */
import { isSupabaseConfigured, supabase } from '@/lib/supabase'
import { resolveCashOnHandBranchId } from '@/services/branchService'

export type CashOnBranchState = {
  ok: boolean
  branchId: string
  requestedBranchId: string
  businessDay: string
  priorBusinessDay: string
  epochDate: string | null
  beginning: number
  cashIn: number
  doctorFeesOut: number
  expenseCashOut: number
  manualDeductions: number
  ending: number
  priorDayEnding: number
  error?: string
}

export type CashOnBranchLedgerRow = {
  date: string
  cashIn: number
  doctorFeesOut: number
  expenseCashOut: number
  manualDeductions: number
  ending: number
}

export type CashOnBranchLedger = {
  ok: boolean
  branchId: string
  epochDate: string | null
  fromDay: string
  toDay: string
  rows: CashOnBranchLedgerRow[]
}

export type CashOnBranchReconcile = {
  ok: boolean
  branchId: string
  epochDate: string | null
  toDay: string
  ending: number
  legacyManualDeductedSum: number
  branchCashDeductionsSum: number
  registerManualDeductionsSum: number
  note?: string
  error?: string
  migrationMissing?: boolean
}

export type CashOnBranchTransaction = {
  paymentId: string
  saleId: string
  paidAt: string
  cashAmount: number
  paymentMethod: string
  staffName: string
  services: string
  doctorFeeAmount: number
  isDoctorsProcedure: boolean
}

function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

export async function fetchCashOnBranchState(input: {
  branchId: string
  businessDay: string
}): Promise<CashOnBranchState | null> {
  if (!isSupabaseConfigured || !supabase || !input.branchId || !input.businessDay) return null

  const { data, error } = await supabase.rpc('branch_cash_on_branch_state', {
    p_branch_id: input.branchId,
    p_day: input.businessDay,
  })
  if (error || !data || typeof data !== 'object') {
    console.warn('[cashOnBranch] state', error?.message)
    return null
  }
  const raw = data as Record<string, unknown>
  if (raw.ok === false) {
    return {
      ok: false,
      branchId: input.branchId,
      requestedBranchId: input.branchId,
      businessDay: input.businessDay,
      priorBusinessDay: '',
      epochDate: null,
      beginning: 0,
      cashIn: 0,
      doctorFeesOut: 0,
      expenseCashOut: 0,
      manualDeductions: 0,
      ending: 0,
      priorDayEnding: 0,
      error: String(raw.error ?? 'not allowed'),
    }
  }
  return {
    ok: true,
    branchId: String(raw.branch_id ?? input.branchId),
    requestedBranchId: String(raw.requested_branch_id ?? input.branchId),
    businessDay: String(raw.business_day ?? input.businessDay).slice(0, 10),
    priorBusinessDay: String(raw.prior_business_day ?? '').slice(0, 10),
    epochDate: raw.epoch_date ? String(raw.epoch_date).slice(0, 10) : null,
    beginning: num(raw.beginning),
    cashIn: num(raw.cash_in),
    doctorFeesOut: num(raw.doctor_fees_out),
    expenseCashOut: num(raw.expense_cash_out),
    manualDeductions: num(raw.manual_deductions),
    ending: num(raw.ending),
    priorDayEnding: num(raw.prior_day_ending),
  }
}

export async function fetchCashOnBranchLedger(input: {
  branchId: string
  toDay: string
}): Promise<CashOnBranchLedger | null> {
  if (!isSupabaseConfigured || !supabase || !input.branchId || !input.toDay) return null

  const { data, error } = await supabase.rpc('branch_cash_on_branch_ledger', {
    p_branch_id: input.branchId,
    p_to_day: input.toDay,
  })
  if (error || !data || typeof data !== 'object') return null
  const raw = data as Record<string, unknown>
  if (raw.ok === false) return null
  const rowsRaw = Array.isArray(raw.rows) ? raw.rows : []
  return {
    ok: true,
    branchId: String(raw.branch_id ?? input.branchId),
    epochDate: raw.epoch_date ? String(raw.epoch_date).slice(0, 10) : null,
    fromDay: String(raw.from_day ?? '').slice(0, 10),
    toDay: String(raw.to_day ?? input.toDay).slice(0, 10),
    rows: rowsRaw.map((r) => {
      const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>
      return {
        date: String(o.date ?? '').slice(0, 10),
        cashIn: num(o.cash_in),
        doctorFeesOut: num(o.doctor_fees_out),
        expenseCashOut: num(o.expense_cash_out),
        manualDeductions: num(o.manual_deductions),
        ending: num(o.ending),
      }
    }),
  }
}

export async function fetchCashOnBranchReconcile(input: {
  branchId: string
  toDay: string
}): Promise<CashOnBranchReconcile | null> {
  if (!isSupabaseConfigured || !supabase || !input.branchId || !input.toDay) return null

  const { data, error } = await supabase.rpc('branch_cash_on_branch_reconcile', {
    p_branch_id: input.branchId,
    p_to_day: input.toDay,
  })
  if (error) {
    const migrationMissing = /could not find|does not exist|PGRST202/i.test(error.message || '')
    return {
      ok: false,
      branchId: input.branchId,
      epochDate: null,
      toDay: input.toDay,
      ending: 0,
      legacyManualDeductedSum: 0,
      branchCashDeductionsSum: 0,
      registerManualDeductionsSum: 0,
      migrationMissing,
      error: migrationMissing
        ? 'Apply migration 20261223000052 on Supabase so Deduct includes legacy remittances.'
        : error.message,
    }
  }
  if (!data || typeof data !== 'object') return null
  const raw = data as Record<string, unknown>
  if (raw.ok === false) {
    return {
      ok: false,
      branchId: input.branchId,
      epochDate: null,
      toDay: input.toDay,
      ending: 0,
      legacyManualDeductedSum: 0,
      branchCashDeductionsSum: 0,
      registerManualDeductionsSum: 0,
      error: String(raw.error ?? 'reconcile failed'),
    }
  }
  return {
    ok: true,
    branchId: String(raw.branch_id ?? input.branchId),
    epochDate: raw.epoch_date ? String(raw.epoch_date).slice(0, 10) : null,
    toDay: String(raw.to_day ?? input.toDay).slice(0, 10),
    ending: num(raw.ending),
    legacyManualDeductedSum: num(raw.legacy_manual_deducted_sum),
    branchCashDeductionsSum: num(raw.branch_cash_deductions_sum),
    registerManualDeductionsSum: num(raw.register_manual_deductions_sum),
    note: raw.note ? String(raw.note) : undefined,
  }
}

export async function fetchCashOnBranchTransactions(input: {
  branchId: string
  businessDay: string
}): Promise<CashOnBranchTransaction[]> {
  if (!isSupabaseConfigured || !supabase || !input.branchId || !input.businessDay) return []

  const { data, error } = await supabase.rpc('branch_cash_on_branch_transactions', {
    p_branch_id: input.branchId,
    p_day: input.businessDay,
  })
  if (error || !data || typeof data !== 'object') return []
  const raw = data as Record<string, unknown>
  if (raw.ok === false) return []
  const rowsRaw = Array.isArray(raw.rows) ? raw.rows : []
  return rowsRaw.map((r) => {
    const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>
    return {
      paymentId: String(o.payment_id ?? ''),
      saleId: String(o.sale_id ?? ''),
      paidAt: String(o.paid_at ?? ''),
      cashAmount: num(o.cash_amount),
      paymentMethod: String(o.payment_method ?? 'cash'),
      staffName: String(o.staff_name ?? '—'),
      services: String(o.services ?? '—'),
      doctorFeeAmount: num(o.doctor_fee_amount),
      isDoctorsProcedure: Boolean(o.is_doctors_procedure),
    }
  })
}

export type BranchStaffOption = { id: string; fullName: string }

export async function listBranchStaffForDeduction(branchId: string): Promise<BranchStaffOption[]> {
  if (!isSupabaseConfigured || !supabase || !branchId) return []
  const { data, error } = await supabase
    .from('staff')
    .select('id, full_name, branch_id, status')
    .eq('status', 'active')
    .order('full_name')
  if (error || !data) return []
  const canon = resolveCashOnHandBranchId(branchId) ?? branchId
  return data
    .filter((row) => {
      const bid = row.branch_id ? String(row.branch_id) : ''
      const rowCanon = resolveCashOnHandBranchId(bid) ?? bid
      return rowCanon === canon
    })
    .map((row) => ({
      id: String(row.id),
      fullName: String(row.full_name ?? 'Staff'),
    }))
}

export async function insertBranchCashDeduction(input: {
  branchId: string
  businessDate: string
  amount: number
  performedByStaffId: string
  note?: string
}): Promise<void> {
  if (!isSupabaseConfigured || !supabase) {
    throw new Error('Supabase not configured')
  }
  const { data: userData } = await supabase.auth.getUser()
  const uid = userData.user?.id ?? null
  const branchId = resolveCashOnHandBranchId(input.branchId) ?? input.branchId
  const { error } = await supabase.from('branch_cash_deductions').insert({
    branch_id: branchId,
    business_date: input.businessDate.slice(0, 10),
    amount: input.amount,
    performed_by_staff_id: input.performedByStaffId,
    note: input.note?.trim() || null,
    created_by: uid,
  })
  if (error) throw new Error(error.message)
}