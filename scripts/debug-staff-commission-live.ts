import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PERIOD = { from: '2026-11-16', to: '2026-11-30' }

function polyfillBrowser() {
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

function bootstrapScriptEnv() {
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
  Object.defineProperty(import.meta, 'env', {
    value: {
      VITE_SUPABASE_URL: process.env.VITE_SUPABASE_URL ?? '',
      VITE_SUPABASE_ANON_KEY: process.env.VITE_SUPABASE_ANON_KEY ?? '',
      MODE: 'production',
      DEV: false,
      PROD: true,
    },
    configurable: true,
  })
}

function incentiveSalesWindow(periodFrom: string, periodTo: string) {
  const month = periodTo.slice(0, 7)
  const [, mm] = month.split('-').map(Number)
  const monthLast = new Date(Date.UTC(Number(month.slice(0, 4)), mm!, 0)).getUTCDate()
  const day = Number(periodTo.slice(8, 10))
  if (day >= 16) {
    return { from: `${month}-01`, to: `${month}-${String(monthLast).padStart(2, '0')}` }
  }
  return { from: periodFrom, to: periodTo }
}

const TARGETS = [
  'Annie Barba',
  'Heidi Reyes',
  'Hendra Sandigan',
  'Luzviminda De Guzman',
  'Janice Aguirre',
  'Umairah Sukol',
]

async function main() {
  polyfillBrowser()
  bootstrapScriptEnv()
  const { supabase } = await import('../src/lib/supabase.ts')
  if (!supabase) throw new Error('Supabase not configured')
  const email = process.env.IMAJICA_HQ_EMAIL || 'imajica-admin@gmail.com'
  const password = process.env.IMAJICA_HQ_PASSWORD || 'Imajica123'
  const { error } = await supabase.auth.signInWithPassword({ email, password })
  if (error) throw error

  const salesWindow = incentiveSalesWindow(PERIOD.from, PERIOD.to)
  const { preloadSalesData } = await import('../src/services/salesService.ts')
  const { preloadPlanBIncentives } = await import('../src/services/planBIncentiveService.ts')
  const { preloadAccessUsers } = await import('../src/services/userAccessService.ts')
  const { computeAttendancePayroll } = await import('../src/services/payrollAttendanceService.ts')
  const { gatherPayslipIncentives } = await import('../src/services/payslipIncentives.ts')
  const {
    computeClinicManagerCommission,
    computeStaffCommissionFromCmHalf,
    isExcludedFromStaffServicePool,
  } = await import('../src/services/staffCommissionService.ts')
  const { resolvePayrollEmployeeUserIds } = await import('../src/services/payrollAttendanceService.ts')
  const { listAttendanceForBranches } = await import('../src/services/attendanceService.ts')
  const { getBranches } = await import('../src/services/branchService.ts')
  const { getAccessUsers } = await import('../src/services/userAccessService.ts')

  await Promise.all([
    preloadSalesData({ ...salesWindow, force: true }),
    preloadPlanBIncentives(),
    preloadAccessUsers(),
  ])

  const rows = await computeAttendancePayroll(PERIOD.from, PERIOD.to)
  const branches = await getBranches()
  const branchPunches = await listAttendanceForBranches(
    branches.map((b) => b.id),
    PERIOD.from,
    PERIOD.to,
  )

  for (const name of TARGETS) {
    const row = rows.find((r) => r.employee.fullName === name)
    if (!row) {
      console.log(`\n=== ${name}: NOT IN ROSTER ===`)
      continue
    }
    const branchId = row.employee.branchId
    const linked = resolvePayrollEmployeeUserIds(row.employee)
    const scoped = branchId
      ? branchPunches.filter((p) => p.branchId === branchId || !p.branchId)
      : branchPunches
    const excluded = isExcludedFromStaffServicePool(row.matchedUserId, linked)
    const mgr = computeClinicManagerCommission({
      branchId,
      from: salesWindow.from,
      to: salesWindow.to,
    })
    const half = computeStaffCommissionFromCmHalf({
      branchId: branchId!,
      salesFrom: salesWindow.from,
      salesTo: salesWindow.to,
      identityUserIds: linked.length ? linked : row.matchedUserId ? [row.matchedUserId] : [],
      branchPunches: scoped,
      payrollAbsentDateKeys: new Set(
        row.dayDetails.filter((d) => d.status === 'absent').map((d) => d.dateKey),
      ),
    })
    const inc = gatherPayslipIncentives({
      row,
      periodFrom: PERIOD.from,
      periodTo: PERIOD.to,
      attendancePunches: row.matchedUserId
        ? scoped.filter((p) => p.userId === row.matchedUserId)
        : [],
      branchAttendancePunches: scoped,
    })
    const roles = getAccessUsers()
      .filter((u) => linked.includes(u.id))
      .map((u) => `${u.role} (${u.email})`)
    console.log(`\n=== ${name} ===`)
    console.log({
      branchId,
      branchLabel: row.employee.branchLabel,
      matchedUserId: row.matchedUserId,
      linkedUserIds: linked,
      linkedRoles: roles,
      excludedFromPool: excluded,
      daysAbsent: row.dayDetails.filter((d) => d.status === 'absent').length,
      salesWindow,
      cm: mgr,
      cmHalfDebug: half,
      payslip: {
        managerCommission: inc.managerCommission,
        staffSalesCommission: inc.staffSalesCommission,
      },
    })
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})