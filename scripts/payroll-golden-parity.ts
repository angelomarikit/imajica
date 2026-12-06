/**
 * Compare Nov 2026 2nd-cut payroll export columns against golden workbook fixture.
 *
 * Usage:
 *   npm run parity:payroll-golden          # fixture + export split checks (no Supabase)
 *   npm run parity:payroll-golden -- --live # also diff live computed incentives (needs .env)
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TOLERANCE = 0.02
const PERIOD = { from: '2026-11-16', to: '2026-11-30' }

function polyfillLocalStorage() {
  const store = new Map<string, string>()
  globalThis.localStorage = {
    get length() {
      return store.size
    },
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  } as Storage
  if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
      dispatchEvent: () => true,
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as Window & typeof globalThis
  }
}

function near(a: number, b: number, tol = TOLERANCE) {
  return Math.abs(a - b) <= tol
}

function fail(msg: string): never {
  console.error(msg)
  process.exitCode = 1
  throw new Error(msg)
}

async function runStaffBranchCommissionSpecExample() {
  const { staffBranchCommissionFromSalesByDay, isPayrollScheduledWorkday } = await import(
    '../src/services/staffCommissionService.ts'
  )
  const absentDay = '2026-11-17'
  const presentDay = '2026-11-18'
  if (!isPayrollScheduledWorkday(absentDay) || !isPayrollScheduledWorkday(presentDay)) {
    fail('Parity spec dates must be payroll scheduled workdays')
  }
  const salesByDay = new Map<string, number>([
    [absentDay, 100_000],
    [presentDay, 1_900_000],
  ])
  const presentByDay = new Map<string, Set<string>>([
    [absentDay, new Set(['user-a'])],
    [presentDay, new Set(['user-a', 'user-b'])],
  ])
  const shares = staffBranchCommissionFromSalesByDay({
    salesByDay,
    teamUserIds: ['user-a', 'user-b'],
    presentByDay,
  })
  const a = shares.get('user-a') ?? -1
  const b = shares.get('user-b') ?? -1
  if (!near(a, 10_000)) fail(`Staff branch spec: user-a expected 10000, got ${a}`)
  if (!near(b, 9_500)) fail(`Staff branch spec: user-b expected 9500, got ${b}`)
  console.log('Staff branch 0.5% spec example (2M, 100k absent day): OK')
}

async function runFixtureChecks() {
  const { PAYROLL_GOLDEN_NOV_2026, goldenIncentiveBundle, workbookStyleNetPay } = await import(
    '../src/fixtures/payrollGoldenFixture.ts'
  )
  const { splitIncentivesForExport } = await import('../src/utils/payrollExcelExport.ts')

  let issues = 0
  for (const e of PAYROLL_GOLDEN_NOV_2026.employees) {
    const split = splitIncentivesForExport(goldenIncentiveBundle(e))
    const checks: Array<[string, number, number]> = [
      ['attendance', split.noLateNoAbsent, e.attendanceIncentive],
      ['manager Incentives', split.incentivesColumn, e.managerIncentives],
      ['staff pool', split.staffServicePoolColumn, e.staffServicePool],
      ['product 10%', split.productCommissionColumn, e.productCommission],
      ['plan B', split.planB, e.planB],
    ]
    for (const [label, got, want] of checks) {
      if (!near(got, want)) {
        console.error(`[fixture] ${e.staff} — ${label}: got ${got}, want ${want}`)
        issues++
      }
    }
    const wbNet = workbookStyleNetPay(e)
    if (e.netPay !== wbNet && e.otPay > 0 && Math.abs(e.netPay - (wbNet - e.otPay)) < TOLERANCE) {
      // Expected: workbook net often excludes OT; documented in fixture notes.
      continue
    }
    if (!near(e.netPay, wbNet) && e.netPay !== wbNet - e.otPay) {
      console.warn(
        `[fixture] ${e.staff} — netPay ${e.netPay} vs workbookStyleNetPay ${wbNet} (may omit OT)`,
      )
    }
  }
  if (issues > 0) fail(`Fixture export-split checks failed (${issues} mismatches)`)
  console.log(`Fixture checks passed for ${PAYROLL_GOLDEN_NOV_2026.employees.length} employees.`)
}

function loadDotEnv() {
  for (const rel of ['.env', '.env.local']) {
    const p = path.join(ROOT, rel)
    if (!fs.existsSync(p)) continue
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
      if (!m || process.env[m[1]]) continue
      let v = m[2] ?? ''
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1)
      }
      process.env[m[1]] = v
    }
  }
}

async function runLiveCompare() {
  polyfillLocalStorage()
  loadDotEnv()
  const meta = import.meta as ImportMeta & { env?: Record<string, string | boolean> }
  Object.defineProperty(import.meta, 'env', {
    value: {
      ...(meta.env || {}),
      VITE_SUPABASE_URL: process.env.VITE_SUPABASE_URL ?? '',
      VITE_SUPABASE_ANON_KEY: process.env.VITE_SUPABASE_ANON_KEY ?? '',
      MODE: 'production',
      DEV: false,
      PROD: true,
    },
    configurable: true,
  })

  const { isHeadOfficeStaffPerson } = await import('../src/constants/headOfficeStaff.ts')
  const { payrollSpreadsheetLabels } = await import('../src/constants/payrollSpreadsheetExport.ts')
  const { goldenEmployeeByName } = await import('../src/fixtures/payrollGoldenFixture.ts')
  const { isSupabaseConfigured, supabase } = await import('../src/lib/supabase.ts')
  const { gatherPayslipIncentives } = await import('../src/services/payslipIncentives.ts')
  const { computeAttendancePayroll } = await import('../src/services/payrollAttendanceService.ts')
  const { preloadPlanBIncentives } = await import('../src/services/planBIncentiveService.ts')
  const { preloadSalesData } = await import('../src/services/salesService.ts')
  const { preloadAccessUsers } = await import('../src/services/userAccessService.ts')
  const { splitIncentivesForExport } = await import('../src/utils/payrollExcelExport.ts')
  const { listAttendanceForBranches } = await import('../src/services/attendanceService.ts')
  const { getBranches } = await import('../src/services/branchService.ts')

  if (!isSupabaseConfigured || !supabase) {
    fail('Supabase not configured — skip --live or add VITE_* to .env')
  }
  const email = process.env.IMAJICA_HQ_EMAIL || 'imajica-admin@gmail.com'
  const password = process.env.IMAJICA_HQ_PASSWORD || 'Imajica123'
  const { error: loginError } = await supabase.auth.signInWithPassword({ email, password })
  if (loginError) fail(`Login failed: ${loginError.message}`)

  await Promise.all([preloadSalesData({ force: true }), preloadPlanBIncentives(), preloadAccessUsers()])
  const rows = await computeAttendancePayroll(PERIOD.from, PERIOD.to)
  const branches = await getBranches()
  const branchIds = branches.map((b) => b.id)
  const branchPunches = await listAttendanceForBranches(branchIds, PERIOD.from, PERIOD.to)

  let issues = 0
  const compared: string[] = []
  for (const row of rows) {
    const sheetName = payrollSpreadsheetLabels({
      fullName: row.employee.fullName,
      email: row.employee.email,
      matchEmails: row.employee.matchEmails,
      jobTitle: row.employee.jobTitle,
      branchLabel: row.employee.branchLabel,
    }).staff
    const golden = goldenEmployeeByName(sheetName)
    if (!golden) continue

    const headOffice =
      isHeadOfficeStaffPerson({
        email: row.employee.email,
        emails: row.employee.matchEmails,
        fullName: row.employee.fullName,
      }) || !row.employee.branchId
    const scoped = headOffice
      ? branchPunches
      : branchPunches.filter((p) => p.branchId === row.employee.branchId)
    const punches = row.matchedUserId ? scoped.filter((p) => p.userId === row.matchedUserId) : []
    const inc = gatherPayslipIncentives({
      row,
      periodFrom: PERIOD.from,
      periodTo: PERIOD.to,
      attendancePunches: punches,
      branchAttendancePunches: scoped,
    })
    const split = splitIncentivesForExport(inc)
    const cols: Array<[string, number, number]> = [
      ['attendance', split.noLateNoAbsent, golden.attendanceIncentive],
      ['Incentives', split.incentivesColumn, golden.managerIncentives],
      ['staff pool', split.staffServicePoolColumn, golden.staffServicePool],
      ['product', split.productCommissionColumn, golden.productCommission],
      ['plan B', split.planB, golden.planB],
    ]
    compared.push(sheetName)
    for (const [label, got, want] of cols) {
      if (!near(got, want)) {
        console.error(`[live] ${sheetName} — ${label}: got ${got}, want ${want}`)
        issues++
      }
    }
  }

  const missing = (await import('../src/fixtures/payrollGoldenNov2026SecondCut.json', {
    with: { type: 'json' },
  })).default.employees
    .map((e: { staff: string }) => e.staff)
    .filter((name: string) => !compared.includes(name))
  if (missing.length) {
    console.warn(`[live] No roster match for golden rows: ${missing.join(', ')}`)
  }

  const reportPath = path.join(ROOT, 'reports', 'payroll-golden-parity-live.json')
  fs.mkdirSync(path.dirname(reportPath), { recursive: true })
  fs.writeFileSync(
    reportPath,
    JSON.stringify({ period: PERIOD, compared, issues, missing }, null, 2),
  )
  if (issues > 0) fail(`Live compare: ${issues} column mismatch(es) — see console`)
  console.log(`Live compare passed for ${compared.length} golden rows. Report: ${reportPath}`)
}

async function main() {
  polyfillLocalStorage()
  await runStaffBranchCommissionSpecExample()
  await runFixtureChecks()
  if (process.argv.includes('--live')) {
    await runLiveCompare()
  } else {
    console.log('Skipping live Supabase compare (pass --live to enable).')
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})