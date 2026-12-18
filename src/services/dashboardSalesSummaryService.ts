import { isSupabaseConfigured, supabase } from '@/lib/supabase'
import { BRANCH_IDS } from '@/constants/teamAccountsSeed'
import { cashBusinessDayBounds } from '@/services/cashDrawerService'
import { clinicNameKey } from '@/services/branchService'
import { requireSupabaseSession, softRefreshSupabaseSession } from '@/utils/supabaseSession'
import { markSupabaseOp, shouldThrottleSupabaseOp } from '@/utils/supabaseLoadThrottle'

export type BranchDashboardSalesSummary = {
  ok: boolean
  error?: string
  branchId: string
  from: string
  to: string
  today: string
  /** Clinic-recognized (doctor procedure = clinic net). */
  rangeSales: number
  /** Gross customer paid (sum total_amount). */
  rangeGross: number
  rangeCount: number
  todaySales: number
  todayGross: number
  todayCount: number
  monthSales: number
  monthGross: number
  monthLabel: string
  patients: number
  bookings: number
  /** Doctor fees on doctor's-procedure sales in range. */
  doctorFees: number
  latestSaleDate: string | null
}

export type OrgBranchSalesRow = {
  branchId: string
  branchName: string
  clinicNet: number
  gross: number
  todayClinicNet: number
  todayGross: number
  monthClinicNet: number
  monthGross: number
  cashToday: number
  saleCount: number
  bookingCount: number
  patientCount: number
  doctorFees: number
}

export type OrgDashboardSalesByBranch = {
  ok: boolean
  error?: string
  from: string
  to: string
  today: string
  branches: OrgBranchSalesRow[]
}

/** Avoid hammering RPC after 429 — clears on full page reload. */
const cooldownUntil = new Map<string, number>()

const COH_TIMEOUT_COOLDOWN_MS = 120_000
export const COH_CROSS_TAB_THROTTLE_MS = 90_000
const COH_SNAPSHOT_PREFIX = 'imajica:coh-snapshot:'

function cohSnapshotKey(branchId: string, cashDay: string) {
  return `${COH_SNAPSHOT_PREFIX}${branchId}:${cashDay}`
}

function readCohSnapshot(
  branchId: string,
  cashDay: string,
  maxAgeMs = COH_CROSS_TAB_THROTTLE_MS * 2,
): BranchCashOnHandState | null {
  try {
    const raw = localStorage.getItem(cohSnapshotKey(branchId, cashDay))
    if (!raw) return null
    const parsed = JSON.parse(raw) as { at: number; state: BranchCashOnHandState }
    if (!parsed?.state || Date.now() - parsed.at > maxAgeMs) {
      return null
    }
    return parsed.state
  } catch {
    return null
  }
}

function writeCohSnapshot(branchId: string, cashDay: string, state: BranchCashOnHandState) {
  try {
    localStorage.setItem(
      cohSnapshotKey(branchId, cashDay),
      JSON.stringify({ at: Date.now(), state }),
    )
  } catch {
    /* quota / private mode */
  }
}

/** Clear cached COH after expenses / manual drawer changes so the next fetch hits the server. */
export function invalidateCohSnapshotsForBranch(branchId: string) {
  try {
    const prefix = `${COH_SNAPSHOT_PREFIX}${branchId}:`
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k?.startsWith(prefix)) keys.push(k)
    }
    for (const k of keys) localStorage.removeItem(k)
  } catch {
    /* private mode */
  }
}

/** Rebuilds Cash on Branch register after an expense change (not legacy till). */
export async function refreshCashOnHandAfterExpense(input: {
  branchId: string
  expenseDate: string
  priorExpenseDate?: string
}): Promise<void> {
  if (!isSupabaseConfigured || !supabase || !input.branchId || !input.expenseDate) return
  const day = input.expenseDate.slice(0, 10)
  const prior = input.priorExpenseDate?.slice(0, 10)
  const { error } = await supabase.rpc('refresh_cash_on_hand_after_expense', {
    p_branch_id: input.branchId,
    p_expense_day: day,
    ...(prior && prior !== day ? { p_prior_expense_day: prior } : {}),
  })
  if (error && !/could not find|does not exist|PGRST202/i.test(error.message || '')) {
    console.warn('[cash] refresh after expense', error.message)
  }
}

function isStatementTimeoutMessage(msg: string): boolean {
  return /timeout|57014|canceling statement/i.test(msg)
}

export type CashOnHandFetchFailure =
  | 'cooldown'
  | 'timeout'
  | 'rate_limit'
  | 'missing_rpc'
  | 'denied'
  | 'other'

export type BranchCashOnHandFetchResult = {
  state: BranchCashOnHandState | null
  failure?: CashOnHandFetchFailure
  message?: string
  /** Served from browser cache while the 90s cross-tab throttle is active. */
  fromCache?: boolean
}

export type OrgCashOnHandFetchResult = {
  state: OrgCashOnHandState | null
  failure?: CashOnHandFetchFailure
  message?: string
}

function num(v: unknown) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function mapSummary(raw: Record<string, unknown>): BranchDashboardSalesSummary {
  return {
    ok: raw.ok !== false,
    error: typeof raw.error === 'string' ? raw.error : undefined,
    branchId: String(raw.branch_id ?? ''),
    from: String(raw.from ?? ''),
    to: String(raw.to ?? ''),
    today: String(raw.today ?? ''),
    rangeSales: num(raw.range_sales),
    rangeGross: num(raw.range_gross),
    rangeCount: num(raw.range_count),
    todaySales: num(raw.today_sales),
    todayGross: num(raw.today_gross),
    todayCount: num(raw.today_count),
    monthSales: num(raw.month_sales),
    monthGross: num(raw.month_gross),
    monthLabel: String(raw.month_label ?? ''),
    patients: num(raw.patients),
    bookings: num(raw.bookings),
    doctorFees: num(raw.doctor_fees),
    latestSaleDate: raw.latest_sale_date ? String(raw.latest_sale_date) : null,
  }
}

export type DashboardRpcResult<T> =
  | { status: 'ok'; data: T }
  | { status: 'error'; message: string }
  | { status: 'loading' }

/**
 * Server-side dashboard totals for one clinic.
 * No localStorage fallback — caller must surface errors.
 */
const HQ_SENTINEL = '00000000-0000-0000-0000-000000000001'

function namesMatch(a: string, b: string) {
  const left = clinicNameKey(a)
  const right = clinicNameKey(b)
  if (!left || !right) return false
  return left === right || left.includes(right) || right.includes(left)
}

/** Branch ids this signed-in user is actually assigned to (role row or profile). */
async function ownedClinicBranches(): Promise<{ id: string; name: string }[]> {
  if (!supabase) return []
  const { data: userData } = await supabase.auth.getUser()
  const uid = userData.user?.id
  if (!uid) return []
  const [{ data: roles }, { data: profile }] = await Promise.all([
    supabase.from('user_roles').select('branch_id').eq('user_id', uid),
    supabase.from('profiles').select('preferred_branch_id').eq('id', uid).maybeSingle(),
  ])
  const ids = [
    ...new Set(
      [
        ...(roles ?? []).map((r) => (r.branch_id ? String(r.branch_id) : '')),
        profile?.preferred_branch_id ? String(profile.preferred_branch_id) : '',
      ].filter((id) => id && id !== HQ_SENTINEL && id !== '22222222-2222-2222-2222-222222222207'),
    ),
  ]
  if (!ids.length) return []
  const { data: branches } = await supabase.from('branches').select('id, name').in('id', ids)
  const names = new Map((branches ?? []).map((b) => [String(b.id), String(b.name ?? '')]))
  return ids.map((id) => ({ id, name: names.get(id) ?? '' }))
}

async function callBranchDashboardSalesSummary(input: {
  branchId: string
  from: string
  to: string
  today?: string
}): Promise<DashboardRpcResult<BranchDashboardSalesSummary>> {
  if (!isSupabaseConfigured || !supabase || !input.branchId) {
    return { status: 'error', message: 'Supabase is not configured' }
  }

  const coolKey = `branch:${input.branchId}`
  const cool = cooldownUntil.get(coolKey) ?? 0
  if (cool > Date.now()) {
    return { status: 'error', message: 'Sales summary temporarily rate-limited. Try again shortly.' }
  }

  const { data, error } = await supabase.rpc('branch_dashboard_sales_summary', {
    p_branch_id: input.branchId,
    p_from: input.from,
    p_to: input.to,
    p_today: input.today || undefined,
  })

  if (error) {
    const msg = error.message || ''
    if (/429|rate limit|too many/i.test(msg) || (error as { status?: number }).status === 429) {
      cooldownUntil.set(coolKey, Date.now() + 60_000)
      return { status: 'error', message: 'Sales summary rate-limited. Try again in a minute.' }
    }
    console.error('[dashboard] sales summary rpc failed', msg)
    return { status: 'error', message: msg || 'Could not load sales from server' }
  }
  if (!data || typeof data !== 'object') {
    return { status: 'error', message: 'Could not load sales from server' }
  }
  const mapped = mapSummary(data as Record<string, unknown>)
  if (!mapped.ok) {
    return {
      status: 'error',
      message: mapped.error || 'Not allowed to load sales for this branch',
    }
  }
  return { status: 'ok', data: mapped }
}

export async function fetchBranchDashboardSalesSummary(input: {
  branchId: string
  branchName?: string
  from: string
  to: string
  today?: string
}): Promise<DashboardRpcResult<BranchDashboardSalesSummary>> {
  // Let Supabase server validate the JWT directly instead of blocking on local
  // clock checks (fixes PCs with skewed clocks / concurrent refresh races).
  if (isSupabaseConfigured && supabase) {
    const { data } = await supabase.auth.getSession()
    if (!data.session?.access_token) {
      await softRefreshSupabaseSession()
    }
  }

  let first = await callBranchDashboardSalesSummary(input)

  // If the server itself says the JWT is expired / missing, refresh once and retry.
  if (first.status === 'error' && /session expired|jwt expired|invalid jwt|401/i.test(first.message)) {
    const firstMsg = first.message
    try {
      await requireSupabaseSession()
      first = await callBranchDashboardSalesSummary(input)
    } catch {
      return {
        status: 'error',
        message: `Session expired (${firstMsg}). Check that this PC's date/time is set to automatic, sign out and sign in again, then click Retry.`,
      }
    }
  }

  if (first.status !== 'error' || !/not allowed|session expired/i.test(first.message)) {
    return first
  }

  // Desktop sessions were asking for a cached Lipa/Cainta/… id the role row
  // does not contain. Retry once with the branch this login actually owns.
  const owned = await ownedClinicBranches()
  const wanted = input.branchName || ''
  const sameName = wanted ? owned.filter((b) => namesMatch(b.name, wanted)) : []
  const candidates = [
    ...sameName.map((b) => b.id),
    ...(owned.length === 1 ? [owned[0]!.id] : []),
  ].filter((id) => id && id !== input.branchId)

  for (const branchId of [...new Set(candidates)]) {
    const retry = await callBranchDashboardSalesSummary({ ...input, branchId })
    if (retry.status === 'ok') return retry
  }
  return first
}

/**
 * HQ / OM All Branches — per-clinic clinic_net + gross from Supabase only.
 */
export async function fetchOrgDashboardSalesByBranch(input: {
  from: string
  to: string
  today?: string
}): Promise<DashboardRpcResult<OrgDashboardSalesByBranch>> {
  if (!isSupabaseConfigured || !supabase) {
    return { status: 'error', message: 'Supabase is not configured' }
  }

  const coolKey = 'org:by-branch'
  const cool = cooldownUntil.get(coolKey) ?? 0
  if (cool > Date.now()) {
    return { status: 'error', message: 'Org sales temporarily rate-limited. Try again shortly.' }
  }

  const { data, error } = await supabase.rpc('org_dashboard_sales_by_branch', {
    p_from: input.from,
    p_to: input.to,
    p_today: input.today || undefined,
  })

  if (error) {
    const msg = error.message || ''
    if (/429|rate limit|too many/i.test(msg) || (error as { status?: number }).status === 429) {
      cooldownUntil.set(coolKey, Date.now() + 60_000)
      return { status: 'error', message: 'Org sales rate-limited. Try again in a minute.' }
    }
    console.error('[dashboard] org sales by branch rpc failed', msg)
    return { status: 'error', message: msg || 'Could not load branch sales from server' }
  }
  if (!data || typeof data !== 'object') {
    return { status: 'error', message: 'Could not load branch sales from server' }
  }
  const raw = data as Record<string, unknown>
  if (raw.ok === false) {
    return {
      status: 'error',
      message: typeof raw.error === 'string' ? raw.error : 'Not allowed to load org sales',
    }
  }
  const branchesRaw = Array.isArray(raw.branches) ? raw.branches : []
  const branches: OrgBranchSalesRow[] = branchesRaw.map((row) => {
    const r = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>
    return {
      branchId: String(r.branch_id ?? ''),
      branchName: String(r.branch_name ?? ''),
      clinicNet: num(r.clinic_net),
      gross: num(r.gross),
      todayClinicNet: num(r.today_clinic_net),
      todayGross: num(r.today_gross),
      monthClinicNet: num(r.month_clinic_net),
      monthGross: num(r.month_gross),
      cashToday: num(r.cash_today),
      saleCount: num(r.sale_count),
      bookingCount: num(r.booking_count),
      patientCount: num(r.patient_count),
      doctorFees: num(r.doctor_fees),
    }
  })
  return {
    status: 'ok',
    data: {
      ok: true,
      from: String(raw.from ?? input.from),
      to: String(raw.to ?? input.to),
      today: String(raw.today ?? input.today ?? ''),
      branches,
    },
  }
}

/**
 * Physical cash collected in the till for one clinic over a cash business day
 * (8:00 AM Manila window). No local fallback — null means unavailable.
 */
export async function fetchBranchCashCollected(input: {
  branchId: string
  /** Cash business date key YYYY-MM-DD (8am Manila day). */
  cashDay: string
}): Promise<number | null> {
  if (!isSupabaseConfigured || !supabase || !input.branchId || !input.cashDay) return null

  const coolKey = `cash:${input.branchId}`
  const cool = cooldownUntil.get(coolKey) ?? 0
  if (cool > Date.now()) return null

  const { fromIso, toIso } = cashBusinessDayBounds(input.cashDay)
  const { data, error } = await supabase.rpc('branch_cash_collected', {
    p_branch_id: input.branchId,
    p_from: fromIso,
    p_to: toIso,
  })

  if (error) {
    const msg = error.message || ''
    if (/429|rate limit|too many/i.test(msg) || (error as { status?: number }).status === 429) {
      cooldownUntil.set(coolKey, Date.now() + 60_000)
      console.warn('[dashboard] cash collected rate-limited')
      return null
    }
    if (/could not find|does not exist|PGRST202/i.test(msg)) {
      console.warn('[dashboard] branch_cash_collected missing — apply migration 20261111000105')
      return null
    }
    console.error('[dashboard] cash collected rpc failed', msg)
    return null
  }
  const n = Number(data)
  return Number.isFinite(n) ? n : 0
}

/**
 * Doctor procedure fees paid from cash drawer for one clinic over a cash business day
 * (8:00 AM Manila window). No local fallback — null means unavailable.
 */
export async function fetchBranchDoctorFeesCashDay(input: {
  branchId: string
  cashDay: string
}): Promise<number | null> {
  if (!isSupabaseConfigured || !supabase || !input.branchId || !input.cashDay) return null

  const coolKey = `doctor-cash:${input.branchId}`
  const cool = cooldownUntil.get(coolKey) ?? 0
  if (cool > Date.now()) return null

  const { fromIso, toIso } = cashBusinessDayBounds(input.cashDay)
  const { data, error } = await supabase.rpc('branch_doctor_fees_cash_day', {
    p_branch_id: input.branchId,
    p_from: fromIso,
    p_to: toIso,
  })

  if (error) {
    const msg = error.message || ''
    if (/429|rate limit|too many/i.test(msg) || (error as { status?: number }).status === 429) {
      cooldownUntil.set(coolKey, Date.now() + 60_000)
      console.warn('[dashboard] doctor fees cash day rate-limited')
      return null
    }
    if (/could not find|does not exist|PGRST202/i.test(msg)) {
      console.warn(
        '[dashboard] branch_doctor_fees_cash_day missing — apply migration 20261115000113',
      )
      return null
    }
    console.error('[dashboard] doctor fees cash day rpc failed', msg)
    return null
  }
  const n = Number(data)
  return Number.isFinite(n) ? n : 0
}

export type BranchCashOnHandState = {
  ok: boolean
  error?: string
  branchId: string
  cashDay: string
  priorCashDay: string
  beginning: number
  beginningSource: 'confirmed_anchor' | 'computed_carry' | string
  lastConfirmedDate: string | null
  unclosedDays: number
  carriedBalance: number
  cashIn: number
  expenseCashOut: number
  doctorFeesCashDay: number
  manualDeducted: number
  ending: number
  priorDayComputedCash: number
  priorDayDoctorFees: number
  priorDayExpenseCashOut: number
  priorDayEnding: number
  priorDayConfirmedEnding: number | null
  priorDayComputedEnding: number
  carryReconcileGap: number
  cashOnHandEpoch: string | null
}

/** Company clinics rolling out Cash on Hand from this business date (ignore earlier cash). */
export const CASH_ON_HAND_ROLLOUT_EPOCH = '2026-11-13'

const BRANCHES_WITH_CASH_EPOCH = new Set<string>([
  BRANCH_IDS.sanMateo,
  BRANCH_IDS.cainta,
  BRANCH_IDS.pasig,
  BRANCH_IDS.lipa,
])

/** @deprecated use cashOnHandEpochForBranch */
export const PASIG_CASH_ON_HAND_EPOCH = CASH_ON_HAND_ROLLOUT_EPOCH

export function cashOnHandEpochForBranch(branchId: string): string | null {
  return BRANCHES_WITH_CASH_EPOCH.has(branchId) ? CASH_ON_HAND_ROLLOUT_EPOCH : null
}

export type OrgCashOnHandState = {
  ok: boolean
  error?: string
  cashDay: string
  beginning: number
  ending: number
  carriedBalance: number
  cashIn: number
  expenseCashOut: number
  doctorFeesCashDay: number
  manualDeducted: number
  unclosedDays: number
  branches: BranchCashOnHandState[]
}

function mapBranchCashOnHandState(raw: Record<string, unknown>): BranchCashOnHandState {
  return {
    ok: raw.ok !== false,
    error: typeof raw.error === 'string' ? raw.error : undefined,
    branchId: String(raw.branch_id ?? ''),
    cashDay: String(raw.cash_day ?? '').slice(0, 10),
    priorCashDay: String(raw.prior_cash_day ?? '').slice(0, 10),
    beginning: num(raw.beginning),
    beginningSource: String(raw.beginning_source ?? 'computed_carry'),
    lastConfirmedDate: raw.last_confirmed_date
      ? String(raw.last_confirmed_date).slice(0, 10)
      : null,
    unclosedDays: num(raw.unclosed_days),
    carriedBalance: num(raw.carried_balance ?? raw.beginning),
    cashIn: num(raw.cash_in),
    expenseCashOut: num(raw.expense_cash_out),
    doctorFeesCashDay: num(raw.doctor_fees_cash_day),
    manualDeducted: num(raw.manual_deducted),
    ending: num(raw.ending),
    priorDayComputedCash: num(raw.prior_day_computed_cash),
    priorDayDoctorFees: num(raw.prior_day_doctor_fees),
    priorDayExpenseCashOut: num(raw.prior_day_expense_cash_out),
    priorDayEnding: num(raw.prior_day_ending ?? raw.beginning),
    priorDayConfirmedEnding:
      raw.prior_day_confirmed_ending != null && raw.prior_day_confirmed_ending !== ''
        ? num(raw.prior_day_confirmed_ending)
        : null,
    priorDayComputedEnding: num(raw.prior_day_computed_ending),
    carryReconcileGap: num(raw.carry_reconcile_gap),
    cashOnHandEpoch: raw.cash_on_hand_epoch
      ? String(raw.cash_on_hand_epoch).slice(0, 10)
      : null,
  }
}

export async function fetchBranchCashOnHandState(input: {
  branchId: string
  cashDay: string
}): Promise<BranchCashOnHandFetchResult> {
  if (!isSupabaseConfigured || !supabase || !input.branchId || !input.cashDay) {
    return { state: null, failure: 'other', message: 'Supabase not configured' }
  }

  const coolKey = `cash-state:${input.branchId}`
  const cool = cooldownUntil.get(coolKey) ?? 0
  if (cool > Date.now()) {
    return {
      state: null,
      failure: 'cooldown',
      message: 'Cash on Hand temporarily rate-limited. Try again shortly.',
    }
  }

  const crossTabKey = `coh:${input.branchId}:${input.cashDay}`
  if (shouldThrottleSupabaseOp(crossTabKey, COH_CROSS_TAB_THROTTLE_MS)) {
    const cached = readCohSnapshot(input.branchId, input.cashDay)
    if (cached) {
      return { state: cached, fromCache: true }
    }
    const stale = readCohSnapshot(input.branchId, input.cashDay, 24 * 60 * 60 * 1000)
    if (stale) {
      return { state: stale, fromCache: true }
    }
    return {
      state: null,
      failure: 'cooldown',
      message:
        'Cash on Hand was skipped to reduce server load (loaded recently on this browser). Wait ~90 seconds and refresh.',
    }
  }

  const { data, error } = await supabase.rpc('branch_cash_on_hand_state', {
    p_branch_id: input.branchId,
    p_cash_day: input.cashDay,
  })

  if (error) {
    const msg = error.message || ''
    if (/429|rate limit|too many/i.test(msg) || (error as { status?: number }).status === 429) {
      cooldownUntil.set(coolKey, Date.now() + 60_000)
      console.warn('[dashboard] cash on hand state rate-limited')
      return {
        state: null,
        failure: 'rate_limit',
        message: 'Cash on Hand is rate-limited. Try again in a minute.',
      }
    }
    if (isStatementTimeoutMessage(msg)) {
      cooldownUntil.set(coolKey, Date.now() + COH_TIMEOUT_COOLDOWN_MS)
      console.warn('[dashboard] cash on hand state timed out')
      return {
        state: null,
        failure: 'timeout',
        message: 'Cash on Hand is busy on the server. Try again in a minute.',
      }
    }
    if (/could not find|does not exist|PGRST202/i.test(msg)) {
      console.warn(
        '[dashboard] branch_cash_on_hand_state missing — apply migration 20261115000114',
      )
      return { state: null, failure: 'missing_rpc', message: msg }
    }
    console.error('[dashboard] cash on hand state rpc failed', msg)
    return { state: null, failure: 'other', message: msg || 'Request failed' }
  }
  if (!data || typeof data !== 'object') {
    return { state: null, failure: 'other', message: 'Empty response' }
  }
  const mapped = mapBranchCashOnHandState(data as Record<string, unknown>)
  if (!mapped.ok) {
    console.warn('[dashboard] cash on hand state denied', mapped.error)
    return { state: null, failure: 'denied', message: mapped.error || 'Not allowed' }
  }
  markSupabaseOp(crossTabKey)
  writeCohSnapshot(input.branchId, input.cashDay, mapped)
  return { state: mapped, fromCache: false }
}

export type BranchCashLedgerRow = {
  date: string
  cashIn: number
  expenseCashOut: number
  doctorFeesCashDay: number
  manualDeducted: number
  runningEnding: number
}

export type BranchCashOnHandLedger = {
  ok: boolean
  branchId: string
  epochDate: string | null
  fromDay: string
  toDay: string
  rows: BranchCashLedgerRow[]
}

export async function fetchBranchCashOnHandLedger(input: {
  branchId: string
  toDay: string
}): Promise<BranchCashOnHandLedger | null> {
  if (!isSupabaseConfigured || !supabase || !input.branchId || !input.toDay) return null

  const { data, error } = await supabase.rpc('branch_cash_on_hand_ledger', {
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
      const obj = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>
      return {
        date: String(obj.date ?? '').slice(0, 10),
        cashIn: num(obj.cash_in),
        expenseCashOut: num(obj.expense_cash_out),
        doctorFeesCashDay: num(obj.doctor_fees_cash_day),
        manualDeducted: num(obj.manual_deducted),
        runningEnding: num(obj.running_ending),
      }
    }),
  }
}

export async function fetchOrgCashOnHandState(input: {
  cashDay: string
}): Promise<OrgCashOnHandFetchResult> {
  if (!isSupabaseConfigured || !supabase || !input.cashDay) {
    return { state: null, failure: 'other', message: 'Supabase not configured' }
  }

  const coolKey = 'cash-state:org'
  const cool = cooldownUntil.get(coolKey) ?? 0
  if (cool > Date.now()) {
    return {
      state: null,
      failure: 'cooldown',
      message: 'Cash on Hand temporarily rate-limited. Try again shortly.',
    }
  }

  const { data, error } = await supabase.rpc('org_cash_on_hand_state', {
    p_cash_day: input.cashDay,
  })

  if (error) {
    const msg = error.message || ''
    if (/429|rate limit|too many/i.test(msg) || (error as { status?: number }).status === 429) {
      cooldownUntil.set(coolKey, Date.now() + 60_000)
      return {
        state: null,
        failure: 'rate_limit',
        message: 'Cash on Hand is rate-limited. Try again in a minute.',
      }
    }
    if (isStatementTimeoutMessage(msg)) {
      cooldownUntil.set(coolKey, Date.now() + COH_TIMEOUT_COOLDOWN_MS)
      return {
        state: null,
        failure: 'timeout',
        message: 'Cash on Hand is busy on the server. Try again in a minute.',
      }
    }
    if (/could not find|does not exist|PGRST202/i.test(msg)) {
      console.warn('[dashboard] org_cash_on_hand_state missing — apply migration 20261115000114')
      return { state: null, failure: 'missing_rpc', message: msg }
    }
    console.error('[dashboard] org cash on hand state failed', msg)
    return { state: null, failure: 'other', message: msg || 'Request failed' }
  }
  if (!data || typeof data !== 'object') {
    return { state: null, failure: 'other', message: 'Empty response' }
  }
  const raw = data as Record<string, unknown>
  if (raw.ok === false) {
    return { state: null, failure: 'denied', message: String(raw.error ?? 'Not allowed') }
  }
  const branchesRaw = Array.isArray(raw.branches) ? raw.branches : []
  const branches = branchesRaw.map((row) =>
    mapBranchCashOnHandState((row && typeof row === 'object' ? row : {}) as Record<string, unknown>),
  )
  return {
    state: {
      ok: true,
      cashDay: String(raw.cash_day ?? input.cashDay).slice(0, 10),
      beginning: num(raw.beginning),
      ending: num(raw.ending),
      carriedBalance: num(raw.carried_balance ?? raw.beginning),
      cashIn: num(raw.cash_in),
      expenseCashOut: num(raw.expense_cash_out),
      doctorFeesCashDay: num(raw.doctor_fees_cash_day),
      manualDeducted: num(raw.manual_deducted),
      unclosedDays: num(raw.unclosed_days),
      branches,
    },
  }
}
