/**
 * Build payroll Excel (Payroll + Daily Detail) using the same logic as Attendance Payroll → Export Excel.
 *
 * Usage:
 *   npm run export:payroll -- 2026-11-16 2026-11-30
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function polyfillLocalStorageEarly() {
  const store = new Map<string, string>()
  globalThis.localStorage = {
    get length() {
      return store.size
    },
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => store.delete(key),
  } as Storage
  if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
      dispatchEvent: () => true,
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as Window & typeof globalThis
  }
}

// Node 26: install storage before dynamic imports touch @supabase / services
polyfillLocalStorageEarly()

function polyfillBrowserGlobals() {
  polyfillLocalStorage()
  if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
      dispatchEvent: () => true,
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as Window & typeof globalThis
  }
}

function polyfillLocalStorage() {
  if (typeof globalThis.localStorage !== 'undefined' && globalThis.localStorage != null) return
  const store = new Map<string, string>()
  globalThis.localStorage = {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    key(index: number) {
      return [...store.keys()][index] ?? null
    },
    getItem(key: string) {
      return store.get(key) ?? null
    },
    setItem(key: string, value: string) {
      store.set(key, value)
    },
    removeItem(key: string) {
      store.delete(key)
    },
  } as Storage
}

function loadDotEnv() {
  for (const rel of ['.env', '.env.local']) {
    const p = path.join(ROOT, rel)
    if (!fs.existsSync(p)) continue
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
      if (!m) continue
      let v = m[2] ?? ''
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1)
      }
      if (!process.env[m[1]]) process.env[m[1]] = v
    }
  }
  const meta = import.meta as ImportMeta & { env?: Record<string, string | boolean> }
  const env = {
    ...(meta.env || {}),
    VITE_SUPABASE_URL: process.env.VITE_SUPABASE_URL ?? '',
    VITE_SUPABASE_ANON_KEY: process.env.VITE_SUPABASE_ANON_KEY ?? '',
    MODE: 'production',
    DEV: false,
    PROD: true,
  }
  Object.defineProperty(import.meta, 'env', { value: env, configurable: true })
}

async function main() {
  polyfillBrowserGlobals()
  loadDotEnv()

  const from = process.argv[2] || '2026-11-16'
  const to = process.argv[3] || '2026-11-30'
  const outPath =
    process.argv[4] ||
    path.join(ROOT, 'reports', `imajica-payroll-${from}-${to}.xlsx`)

  const XLSX = await import('xlsx')
  const { isHeadOfficeStaffPerson } = await import('../src/constants/headOfficeStaff.ts')
  const { PAYROLL_DEFAULT_SHIFT } = await import('../src/constants/payrollRosterSeed.ts')
  const { payrollSpreadsheetLabels } = await import('../src/constants/payrollSpreadsheetExport.ts')
  const { getBranches } = await import('../src/services/branchService.ts')
  const {
    formatManilaTime,
    listAttendanceForBranches,
    listAttendanceForUsers,
  } = await import('../src/services/attendanceService.ts')
  const { gatherPayslipIncentives } = await import('../src/services/payslipIncentives.ts')
  const { preloadPlanBIncentives } = await import('../src/services/planBIncentiveService.ts')
  const { computeAttendancePayroll } = await import('../src/services/payrollAttendanceService.ts')
  const { preloadPayrollLeaveAdjustments } = await import('../src/services/payrollLeaveService.ts')
  const { preloadPayslips } = await import('../src/services/payslipService.ts')
  const { preloadSalesData } = await import('../src/services/salesService.ts')
  const { preloadAccessUsers } = await import('../src/services/userAccessService.ts')
  const { buildPayrollSheetRows, splitIncentivesForExport } = await import(
    '../src/utils/payrollExcelExport.ts'
  )
  const { isSupabaseConfigured, supabase } = await import('../src/lib/supabase.ts')

  if (!isSupabaseConfigured || !supabase) {
    throw new Error('Supabase not configured — add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to .env')
  }
  const email = process.env.IMAJICA_HQ_EMAIL || 'imajica-admin@gmail.com'
  const password = process.env.IMAJICA_HQ_PASSWORD || 'Imajica123'
  const { error: loginError } = await supabase.auth.signInWithPassword({ email, password })
  if (loginError) throw new Error(`Supabase login failed: ${loginError.message}`)

  const month = to.slice(0, 7)
  const [yy, mm] = month.split('-').map(Number)
  const monthLast = new Date(Date.UTC(yy!, mm!, 0)).getUTCDate()
  const salesTo =
    Number(to.slice(8, 10)) >= 16
      ? `${month}-${String(monthLast).padStart(2, '0')}`
      : to
  const salesFrom = Number(to.slice(8, 10)) >= 16 ? `${month}-01` : from

  await Promise.all([
    preloadSalesData({ from: salesFrom, to: salesTo, force: true }),
    preloadPlanBIncentives(),
    preloadPayslips(),
    preloadPayrollLeaveAdjustments(),
    preloadAccessUsers(),
  ])

  const rows = await computeAttendancePayroll(from, to)
  const branchPunches = await loadBranchPunches(
    rows,
    from,
    to,
    getBranches,
    listAttendanceForBranches,
    listAttendanceForUsers,
    isHeadOfficeStaffPerson,
  )

  const payrollItems = []
  for (const row of rows) {
    const inc = incentivesForExport(
      row,
      from,
      to,
      branchPunches,
      gatherPayslipIncentives,
      splitIncentivesForExport,
      isHeadOfficeStaffPerson,
    )
    payrollItems.push({ row, inc })
  }

  const shiftLabel = `Tue–Sun ${PAYROLL_DEFAULT_SHIFT.startHour}:${String(PAYROLL_DEFAULT_SHIFT.startMinute).padStart(2, '0')} – ${PAYROLL_DEFAULT_SHIFT.endHour}:${String(PAYROLL_DEFAULT_SHIFT.endMinute).padStart(2, '0')}`
  const summary = buildPayrollSheetRows(payrollItems, { from, to, shiftLabel })

  const detail: (string | number)[][] = [
    [
      'Staff',
      'Date',
      'Status',
      'Time In',
      'Time Out',
      'Late (min)',
      'OT (min)',
      'Undertime (min)',
      'Late ₱',
      'OT ₱',
      'Undertime ₱',
    ],
  ]
  for (const { row } of payrollItems) {
    const sheetStaff = payrollSpreadsheetLabels({
      fullName: row.employee.fullName,
      email: row.employee.email,
      matchEmails: row.employee.matchEmails,
      jobTitle: row.employee.jobTitle,
      branchLabel: row.employee.branchLabel,
    }).staff
    for (const d of row.dayDetails) {
      detail.push([
        sheetStaff,
        d.dateKey,
        d.status,
        d.timeIn ? formatManilaTime(d.timeIn) : '',
        d.timeOut ? formatManilaTime(d.timeOut) : '',
        d.lateMinutes,
        d.overtimeMinutes || 0,
        d.undertimeMinutes,
        d.lateDeduction,
        d.overtimePay || 0,
        d.undertimeDeduction,
      ])
    }
  }

  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(summary), 'Payroll')
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(detail), 'Daily Detail')

  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  XLSX.writeFile(workbook, outPath)

  const missingLink = rows.filter((r) => !r.matchedUserId).map((r) => r.employee.fullName)
  console.log('Payroll export written:', outPath)
  console.log('Period:', from, 'to', to)
  console.log('Staff rows:', rows.length)
  console.log('Daily detail lines:', detail.length - 1)
  if (missingLink.length) {
    console.warn('No timeclock link (check Employee Database):', missingLink.join('; '))
  }
}

async function loadBranchPunches(
  rows: Awaited<ReturnType<typeof import('../src/services/payrollAttendanceService.ts').computeAttendancePayroll>>,
  from: string,
  to: string,
  getBranches: typeof import('../src/services/branchService.ts').getBranches,
  listAttendanceForBranches: typeof import('../src/services/attendanceService.ts').listAttendanceForBranches,
  listAttendanceForUsers: typeof import('../src/services/attendanceService.ts').listAttendanceForUsers,
  isHeadOfficeStaffPerson: typeof import('../src/constants/headOfficeStaff.ts').isHeadOfficeStaffPerson,
) {
  const punchBranchIds = [
    ...new Set(rows.map((r) => r.employee.branchId).filter(Boolean) as string[]),
  ]
  const ids =
    punchBranchIds.length > 0
      ? punchBranchIds
      : getBranches()
          .filter((b) => b.status === 'active' && b.branchType !== 'warehouse')
          .map((b) => b.id)

  const month = to.slice(0, 7)
  const [yy, mm] = month.split('-').map(Number)
  const monthLast = new Date(Date.UTC(yy!, mm!, 0)).getUTCDate()
  const punchFrom = Number(to.slice(8, 10)) >= 16 ? `${month}-01` : from
  const punchTo =
    Number(to.slice(8, 10)) >= 16
      ? `${month}-${String(monthLast).padStart(2, '0')}`
      : to

  const byBranch = await listAttendanceForBranches(ids, punchFrom, punchTo)
  const headOfficeIds = [
    ...new Set(
      rows
        .filter((r) =>
          isHeadOfficeStaffPerson({
            email: r.employee.email,
            emails: r.employee.matchEmails,
            fullName: r.employee.fullName,
          }),
        )
        .flatMap((r) => [r.matchedUserId, r.employee.id].filter(Boolean) as string[]),
    ),
  ]
  if (!headOfficeIds.length) return byBranch

  const byUser = await listAttendanceForUsers(headOfficeIds, punchFrom, punchTo)
  const seen = new Set(byBranch.map((p) => p.id))
  const merged = [...byBranch]
  for (const p of byUser) {
    if (seen.has(p.id)) continue
    seen.add(p.id)
    merged.push(p)
  }
  return merged
}

function incentivesForExport(
  row: Awaited<ReturnType<typeof import('../src/services/payrollAttendanceService.ts').computeAttendancePayroll>>[number],
  periodFrom: string,
  periodTo: string,
  branchAttendancePunches: import('../src/types/index.ts').AttendancePunch[],
  gatherPayslipIncentives: typeof import('../src/services/payslipIncentives.ts').gatherPayslipIncentives,
  splitIncentivesForExport: typeof import('../src/utils/payrollExcelExport.ts').splitIncentivesForExport,
  isHeadOfficeStaffPerson: typeof import('../src/constants/headOfficeStaff.ts').isHeadOfficeStaffPerson,
) {
  const branchId = row.employee.branchId
  const headOfficeEmployee =
    isHeadOfficeStaffPerson({
      email: row.employee.email,
      emails: row.employee.matchEmails,
      fullName: row.employee.fullName,
    }) || branchId === '00000000-0000-0000-0000-000000000001'
  const branchScoped = headOfficeEmployee
    ? branchAttendancePunches
    : branchId
      ? branchAttendancePunches.filter((p) => p.branchId === branchId)
      : branchAttendancePunches
  const attendancePunches = row.matchedUserId
    ? branchScoped.filter((p) => p.userId === row.matchedUserId)
    : []
  const inc = gatherPayslipIncentives({
    row,
    periodFrom,
    periodTo,
    attendancePunches,
    branchAttendancePunches: branchScoped,
  })
  return splitIncentivesForExport(inc)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})