import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Minus, RefreshCw, Wallet } from 'lucide-react'
import { toast } from 'sonner'
import { AdminPageBanner } from '@/components/ui/AdminPageBanner'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { useAuth } from '@/contexts/AuthContext'
import { useBranch } from '@/contexts/BranchContext'
import { useForcedBranchId } from '@/hooks/useEffectiveBranchId'
import { manilaDateKey } from '@/services/attendanceService'
import { resolveCashOnHandBranchId } from '@/services/branchService'
import {
  fetchCashOnBranchLedger,
  fetchCashOnBranchReconcile,
  fetchCashOnBranchState,
  fetchCashOnBranchTransactions,
  fetchOrgClinicCashOnBranchSnapshot,
  insertBranchCashDeduction,
  type CashOnBranchLedger,
  type CashOnBranchReconcile,
  type CashOnBranchState,
  type CashOnBranchTransaction,
  type OrgClinicCashOnBranchSnapshot,
} from '@/services/cashOnBranchService'
import { isSupabaseConfigured } from '@/lib/supabase'
import { formatPesoExact } from '@/utils/currency'
import { canAccessHqOps } from '@/utils/franchiseAccess'

export function CashOnBranchPage() {
  const { user } = useAuth()
  const { branches, selectedBranchId, branchLocked, setSelectedBranchId } = useBranch()
  const forcedBranchId = useForcedBranchId()

  const scopeBranchId =
    forcedBranchId ?? (selectedBranchId === 'all' ? undefined : selectedBranchId)
  const scopeBranchName =
    (scopeBranchId && branches.find((b) => b.id === scopeBranchId)?.name) || user?.branchName || ''

  const cashBranchId = useMemo(() => {
    if (!scopeBranchId) return undefined
    return resolveCashOnHandBranchId(scopeBranchId, scopeBranchName) ?? scopeBranchId
  }, [scopeBranchId, scopeBranchName])

  const [businessDay, setBusinessDay] = useState(() => manilaDateKey())
  const [state, setState] = useState<CashOnBranchState | null>(null)
  const [transactions, setTransactions] = useState<CashOnBranchTransaction[]>([])
  const [ledger, setLedger] = useState<CashOnBranchLedger | null>(null)
  const [reconcile, setReconcile] = useState<CashOnBranchReconcile | null>(null)
  const [orgSnapshot, setOrgSnapshot] = useState<OrgClinicCashOnBranchSnapshot | null>(null)
  const [ledgerOpen, setLedgerOpen] = useState(false)
  const showOrgClinics = canAccessHqOps(user) && !cashBranchId
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [deductOpen, setDeductOpen] = useState(false)
  const [deductAmount, setDeductAmount] = useState('')
  const [deductNote, setDeductNote] = useState('')
  const [deductSaving, setDeductSaving] = useState(false)

  const loadAll = useCallback(async () => {
    if (!isSupabaseConfigured) {
      setLoading(false)
      setError('Supabase not configured')
      return
    }
    if (!cashBranchId) {
      setLoading(true)
      setError(null)
      setState(null)
      setTransactions([])
      setReconcile(null)
      if (showOrgClinics) {
        const snap = await fetchOrgClinicCashOnBranchSnapshot({ businessDay })
        setOrgSnapshot(snap)
        if (!snap?.ok) {
          setError(snap?.error ?? 'Could not load all clinics. Apply migrations through 20261223000054.')
        }
      } else {
        setOrgSnapshot(null)
        setError('Select a clinic branch.')
      }
      setLoading(false)
      return
    }
    setOrgSnapshot(null)
    setLoading(true)
    setError(null)
    try {
      const [st, tx, rec] = await Promise.all([
        fetchCashOnBranchState({ branchId: cashBranchId, businessDay }),
        fetchCashOnBranchTransactions({ branchId: cashBranchId, businessDay }),
        fetchCashOnBranchReconcile({ branchId: cashBranchId, toDay: businessDay }),
      ])
      setReconcile(rec)
      if (!st?.ok) {
        setState(st)
        setError(st?.error ?? 'Could not load Cash on Branch. Apply migration 20261215000142.')
      } else {
        setState(st)
      }
      setTransactions(tx)
      if (ledgerOpen) {
        const led = await fetchCashOnBranchLedger({ branchId: cashBranchId, toDay: businessDay })
        setLedger(led)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Load failed')
    } finally {
      setLoading(false)
    }
  }, [cashBranchId, businessDay, ledgerOpen, showOrgClinics])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  async function toggleLedger() {
    if (!cashBranchId) return
    const next = !ledgerOpen
    setLedgerOpen(next)
    if (next && !ledger) {
      const led = await fetchCashOnBranchLedger({ branchId: cashBranchId, toDay: businessDay })
      setLedger(led)
    }
  }

  async function handleDeduct() {
    if (!cashBranchId) {
      toast.error('Select a clinic branch.')
      return
    }
    const amount = Number(deductAmount.replace(/,/g, ''))
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error('Enter a valid amount.')
      return
    }
    setDeductSaving(true)
    try {
      await insertBranchCashDeduction({
        branchId: cashBranchId,
        businessDate: businessDay,
        amount,
        note: deductNote,
      })
      toast.success('Cash deduction recorded.')
      setDeductOpen(false)
      setDeductAmount('')
      setDeductNote('')
      void loadAll()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setDeductSaving(false)
    }
  }

  const branchLabel = scopeBranchName || 'Clinic'

  return (
    <div className="space-y-6 pb-10">
      <AdminPageBanner
        title="Cash on Branch"
        description={`Physical drawer for ${branchLabel} · calendar day ends 11:59 PM Manila · database only`}
      />

      <div className="flex flex-wrap items-end gap-3">
        {!branchLocked && scopeBranchId === undefined ? (
          <label className="text-xs font-medium text-slate-600">
            Clinic
            <select
              className="mt-1 block rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm"
              value={selectedBranchId === 'all' ? '' : selectedBranchId}
              onChange={(e) => setSelectedBranchId(e.target.value || 'all')}
            >
              <option value="">Select clinic…</option>
              {branches
                .filter((b) => b.branchType !== 'warehouse')
                .map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
            </select>
          </label>
        ) : null}
        <label className="text-xs font-medium text-slate-600">
          Business day
          <input
            type="date"
            className="mt-1 block rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm"
            value={businessDay}
            onChange={(e) => setBusinessDay(e.target.value)}
          />
        </label>
        <Button type="button" variant="secondary" className="rounded-xl" onClick={() => void loadAll()}>
          <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
          Refresh
        </Button>
        {cashBranchId ? (
          <Button type="button" variant="gold" className="rounded-xl" onClick={() => setDeductOpen(true)}>
            <Minus className="mr-1.5 h-3.5 w-3.5" />
            Deduct cash
          </Button>
        ) : null}
        <Link
          to="/admin/operations/expenses"
          className="text-xs font-semibold text-emerald-800 underline-offset-2 hover:underline"
        >
          Log expense
        </Link>
      </div>

      {error ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {error}
        </div>
      ) : null}

      {showOrgClinics && orgSnapshot?.ok ? (
        <Card className="overflow-hidden">
          <div className="border-b border-slate-100 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">All clinics — Cash on Branch</h2>
            <p className="text-xs text-slate-500">
              Same formula as Lipa for {orgSnapshot.businessDay}. Requires migration{' '}
              <strong>20261223000052</strong> (deducts) on the database.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[48rem] text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[10px] font-bold uppercase text-slate-500">
                  <th className="px-3 py-2.5">Clinic</th>
                  <th className="px-3 py-2.5 text-right">Cash in (day)</th>
                  <th className="px-3 py-2.5 text-right">Doctor</th>
                  <th className="px-3 py-2.5 text-right">Expenses</th>
                  <th className="px-3 py-2.5 text-right">Deduct</th>
                  <th className="px-3 py-2.5 text-right">In drawer</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={6} className="px-3 py-8 text-center text-slate-500">
                      Loading…
                    </td>
                  </tr>
                ) : (
                  orgSnapshot.rows.map((row) => (
                    <tr key={row.branchId} className="border-t border-slate-100">
                      <td className="px-3 py-2.5">
                        <span className="font-medium text-slate-900">{row.branchName}</span>
                        <span className="ml-1.5 text-slate-400">{row.branchCode}</span>
                      </td>
                      <td className="px-3 py-2.5 text-right text-emerald-800">
                        {row.cashIn > 0 ? formatPesoExact(row.cashIn) : '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right text-rose-700">
                        {row.doctorFeesOut > 0 ? `−${formatPesoExact(row.doctorFeesOut)}` : '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right text-rose-700">
                        {row.expenseCashOut > 0 ? `−${formatPesoExact(row.expenseCashOut)}` : '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right text-rose-700">
                        {row.manualDeductions > 0 ? `−${formatPesoExact(row.manualDeductions)}` : '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right font-metric font-semibold text-emerald-900">
                        {formatPesoExact(row.ending)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}

      {cashBranchId ? (
      <>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <SummaryCard label="Carried over" value={state?.beginning} loading={loading} />
        <SummaryCard label="Cash in (POS cash payments)" value={state?.cashIn} loading={loading} accent="emerald" />
        <SummaryCard label="Doctor fees (drawer)" value={state?.doctorFeesOut} loading={loading} negate />
        <SummaryCard label="Expenses (deduct drawer)" value={state?.expenseCashOut} loading={loading} negate />
        <SummaryCard label="Manual deductions" value={state?.manualDeductions} loading={loading} negate />
        <SummaryCard label="In drawer now" value={state?.ending} loading={loading} accent="emerald" strong />
      </div>

      <div className="rounded-xl border border-slate-200/90 bg-slate-50/80 px-4 py-3 text-xs text-slate-600">
        <p className="font-semibold text-slate-800">Staff formula (this page only)</p>
        <p className="mt-1 font-mono text-[11px] leading-relaxed text-slate-700">
          Ending = Beginning + Cash in − Doctor fees − Expenses − Deduct
        </p>
        <ul className="mt-2 list-inside list-disc space-y-0.5">
          <li>
            <strong>Cash in</strong> — POS payments tendered as cash (by payment date).
          </li>
          <li>
            <strong>Expenses</strong> — branch expenses with &quot;deduct drawer&quot; (ledger Expenses column).
          </li>
          <li>
            <strong>Deduct</strong> — bank / remittance (new Deduct cash button + legacy worksheet rows).
          </li>
          <li>
            <strong>Doctor</strong> — doctor-procedure fee, only up to cash paid on that sale.
          </li>
        </ul>
      </div>

      {reconcile?.ok === false && reconcile.migrationMissing ? (
        <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
          {reconcile.error} Also apply <strong>20261223000053</strong>. Until then the Deduct column stays
          empty even when remittance data exists in the database.
        </div>
      ) : null}

      {reconcile?.ok &&
      reconcile.legacyManualDeductedSum > 0 &&
      reconcile.registerManualDeductionsSum < reconcile.legacyManualDeductedSum - 0.01 ? (
        <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
          Remittance data in the database totals{' '}
          <strong>{formatPesoExact(reconcile.legacyManualDeductedSum)}</strong> since epoch, but the
          register was not subtracting it. Re-run migration <strong>20261223000052</strong> and refresh —
          the Deduct column should populate.
        </div>
      ) : null}

      <Card className="overflow-hidden">
        <div className="border-b border-slate-100 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-900">Cash payments this day</h2>
          <p className="text-xs text-slate-500">Each row is a cash tender from the POS</p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] text-left text-xs">
            <thead>
              <tr className="border-b border-slate-100 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                <th className="px-4 py-2.5">Time</th>
                <th className="px-4 py-2.5">Services</th>
                <th className="px-4 py-2.5">Staff</th>
                <th className="px-4 py-2.5 text-right">Cash payment</th>
                <th className="px-4 py-2.5 text-right">Doctor fee (drawer)</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    Loading…
                  </td>
                </tr>
              ) : transactions.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    No cash payments on this day.
                  </td>
                </tr>
              ) : (
                transactions.map((row) => (
                  <tr key={row.paymentId} className="border-t border-slate-50">
                    <td className="px-4 py-2.5 text-slate-700">
                      {new Date(row.paidAt).toLocaleString('en-PH', {
                        timeZone: 'Asia/Manila',
                        month: 'short',
                        day: 'numeric',
                        hour: 'numeric',
                        minute: '2-digit',
                      })}
                    </td>
                    <td className="px-4 py-2.5 text-slate-900">{row.services}</td>
                    <td className="px-4 py-2.5">{row.staffName}</td>
                    <td className="px-4 py-2.5 text-right font-metric font-semibold text-emerald-800">
                      +{formatPesoExact(row.cashAmount)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-metric text-rose-700">
                      {row.isDoctorsProcedure && row.doctorFeeAmount > 0
                        ? `−${formatPesoExact(row.doctorFeeAmount)}`
                        : '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Card>

      <Button type="button" variant="secondary" className="rounded-xl" onClick={() => void toggleLedger()}>
        {ledgerOpen ? 'Hide day-by-day ledger' : 'Show day-by-day ledger'}
      </Button>

      {ledgerOpen && ledger ? (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto p-4">
            <table className="w-full min-w-[36rem] text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-[10px] font-bold uppercase text-slate-500">
                  <th className="px-2 py-2">Day</th>
                  <th className="px-2 py-2 text-right">Cash in</th>
                  <th className="px-2 py-2 text-right">Doctor</th>
                  <th className="px-2 py-2 text-right">Expenses</th>
                  <th className="px-2 py-2 text-right">Deduct</th>
                  <th className="px-2 py-2 text-right">Ending</th>
                </tr>
              </thead>
              <tbody>
                {ledger.rows.map((row) => (
                  <tr key={row.date} className="border-t border-slate-100">
                    <td className="px-2 py-2 font-medium">{row.date}</td>
                    <td className="px-2 py-2 text-right text-emerald-800">
                      {row.cashIn > 0 ? formatPesoExact(row.cashIn) : '—'}
                    </td>
                    <td className="px-2 py-2 text-right text-rose-700">
                      {row.doctorFeesOut > 0 ? `−${formatPesoExact(row.doctorFeesOut)}` : '—'}
                    </td>
                    <td className="px-2 py-2 text-right text-rose-700">
                      {row.expenseCashOut > 0 ? `−${formatPesoExact(row.expenseCashOut)}` : '—'}
                    </td>
                    <td className="px-2 py-2 text-right text-amber-800">
                      {row.manualDeductions > 0 ? `−${formatPesoExact(row.manualDeductions)}` : '—'}
                    </td>
                    <td className="px-2 py-2 text-right font-semibold">{formatPesoExact(row.ending)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}
      </>
      ) : null}

      {deductOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-xl">
            <h3 className="flex items-center gap-2 text-base font-semibold text-slate-900">
              <Wallet className="h-4 w-4" />
              Deduct cash — {businessDay}
            </h3>
            <div className="mt-4 space-y-3">
              <label className="block text-xs font-medium text-slate-600">
                Amount (₱)
                <input
                  className="mt-1 w-full rounded-xl border border-slate-200 px-3 py-2 text-sm"
                  value={deductAmount}
                  onChange={(e) => setDeductAmount(e.target.value)}
                />
              </label>
              <label className="block text-xs font-medium text-slate-600">
                Note (optional)
                <input
                  className="mt-1 w-full rounded-xl border border-slate-200 px-3 py-2 text-sm"
                  value={deductNote}
                  onChange={(e) => setDeductNote(e.target.value)}
                />
              </label>
            </div>
            <div className="mt-5 flex gap-2">
              <Button
                type="button"
                variant="secondary"
                className="flex-1 rounded-xl"
                onClick={() => setDeductOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="gold"
                className="flex-1 rounded-xl"
                disabled={deductSaving}
                onClick={() => void handleDeduct()}
              >
                {deductSaving ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function SummaryCard(props: {
  label: string
  value?: number
  loading: boolean
  negate?: boolean
  accent?: 'emerald'
  strong?: boolean
}) {
  const display =
    props.loading || props.value == null
      ? '—'
      : props.negate && props.value > 0
        ? `−${formatPesoExact(props.value)}`
        : formatPesoExact(props.value)
  return (
    <div
      className={`rounded-2xl border p-4 ${
        props.accent === 'emerald'
          ? 'border-emerald-100 bg-emerald-50/50'
          : 'border-slate-200 bg-white'
      }`}
    >
      <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{props.label}</p>
      <p
        className={`mt-2 font-metric text-xl ${props.strong ? 'font-bold text-emerald-950' : 'font-semibold text-slate-900'}`}
      >
        {display}
      </p>
    </div>
  )
}