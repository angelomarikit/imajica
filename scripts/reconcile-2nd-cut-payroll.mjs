/**
 * Compare final.xlsx (2nd cut) with Imajica payroll rules and optional live Supabase profiles.
 *
 * Usage:
 *   node scripts/reconcile-2nd-cut-payroll.mjs "C:/Users/Angelo/Downloads/final.xlsx"
 *   node scripts/reconcile-2nd-cut-payroll.mjs path/to/file.xlsx --write reports/payroll-2nd-cut-reconcile.json
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import XLSX from 'xlsx'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PERIOD = { from: '2026-10-16', to: '2026-10-31' }

const SHIFT = {
  workWeekdays: [0, 2, 3, 4, 5, 6],
  startHour: 9,
  startMinute: 45,
  endHour: 19,
  endMinute: 0,
}
const OT_START_HOUR = 19
const OT_START_MINUTE = 30
const PAID_MINUTES = 480

const APP_RATES = {
  staffSalesCommission: 0.005,
  clinicManagerCommission: 0.01,
  attendanceIncentive: 1000,
  excelProductCommissionLabel: 0.1,
}

function normName(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function namesLooseMatch(a, b) {
  const x = normName(a)
  const y = normName(b)
  if (!x || !y) return false
  if (x === y || x.includes(y) || y.includes(x)) return true
  const xp = x.split(' ')
  const yp = y.split(' ')
  return xp[0] === yp[0] && xp[xp.length - 1] === yp[yp.length - 1]
}

function isScheduledWorkday(dateKey) {
  const d = new Date(`${dateKey}T12:00:00+08:00`)
  return SHIFT.workWeekdays.includes(d.getUTCDay())
}

function manilaDateKey(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(d)
}

function scheduledKeys(from, to) {
  const keys = []
  const cursor = new Date(`${from}T12:00:00+08:00`)
  const end = new Date(`${to}T12:00:00+08:00`)
  while (cursor <= end) {
    const key = manilaDateKey(cursor)
    if (isScheduledWorkday(key)) keys.push(key)
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return keys
}

function parseTimeToMinutes(hhmm) {
  const s = String(hhmm || '').trim()
  const m = s.match(/(\d{1,2}):(\d{2})/)
  if (!m) return null
  let h = Number(m[1])
  const min = Number(m[2])
  if (/pm/i.test(s) && h < 12) h += 12
  if (/am/i.test(s) && h === 12) h = 0
  return h * 60 + min
}

function recomputeDayPeso(salaryPerDay, timeIn, timeOut) {
  const scheduleStart = SHIFT.startHour * 60 + SHIFT.startMinute
  const scheduleEnd = SHIFT.endHour * 60 + SHIFT.endMinute
  const otStart = OT_START_HOUR * 60 + OT_START_MINUTE
  const perMinute = salaryPerDay / PAID_MINUTES
  const inMin = parseTimeToMinutes(timeIn)
  if (inMin == null) {
    return { lateMinutes: 0, undertimeMinutes: 0, overtimeMinutes: 0, lateDeduction: 0, undertimeDeduction: 0, overtimePay: 0 }
  }
  const lateMinutes = Math.max(0, inMin - scheduleStart)
  let undertimeMinutes = 0
  let overtimeMinutes = 0
  if (timeOut) {
    const outMin = parseTimeToMinutes(timeOut)
    if (outMin != null) {
      undertimeMinutes = Math.max(0, scheduleEnd - outMin)
      overtimeMinutes = Math.max(0, outMin - otStart)
    }
  }
  return {
    lateMinutes,
    undertimeMinutes,
    overtimeMinutes,
    lateDeduction: Math.round(lateMinutes * perMinute * 100) / 100,
    undertimeDeduction: Math.round(undertimeMinutes * perMinute * 100) / 100,
    overtimePay: Math.round(overtimeMinutes * perMinute * 100) / 100,
  }
}

function parsePayrollSheet(rows) {
  const staff = []
  let section = ''
  for (const r of rows) {
    const c0 = r[0]
    if (typeof c0 === 'string' && c0 && !r[1] && c0 === c0.toUpperCase() && c0.length < 24) {
      section = c0
      continue
    }
    if (!c0 || !r[1] || typeof r[3] !== 'number') continue
    staff.push({
      section,
      name: String(c0),
      position: String(r[1] || ''),
      branch: String(r[2] || ''),
      salaryPerDay: r[3],
      daysPresent: Number(r[4]) || 0,
      daysAbsent: Number(r[5]) || 0,
      sl: Number(r[6]) || 0,
      vl: Number(r[7]) || 0,
      slVlPay: Number(r[8]) || 0,
      lateMin: Number(r[9]) || 0,
      otMin: Number(r[10]) || 0,
      otPay: Number(r[11]) || 0,
      undertimeMin: Number(r[12]) || 0,
      gross: Number(r[13]) || 0,
      incentives: Number(r[14]) || 0,
      productCommission10: Number(r[15]) || 0,
      planB: Number(r[16]) || 0,
      noLateNoAbsent: Number(r[17]) || 0,
      lateDeduction: Number(r[18]) || 0,
      undertimeDeduction: Number(r[19]) || 0,
      sssMpf: Number(r[20]) || 0,
      pagibig: Number(r[21]) || 0,
      philhealth: Number(r[22]) || 0,
      otherDeduction: Number(r[23]) || 0,
      allowance: Number(r[24]) || 0,
      secondCut: String(r[25] || ''),
      totalDeductions: Number(r[26]) || 0,
      netPayIncl: Number(r[27]) || 0,
      totalSalary: Number(r[28]) || 0,
    })
  }
  return staff
}

function parseDailyDetail(rows) {
  const byStaff = new Map()
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i]
    const name = String(r[0] || '').trim()
    const dateKey = String(r[1] || '').slice(0, 10)
    if (!name || !dateKey) continue
    const status = String(r[2] || '').toLowerCase()
    if (!byStaff.has(name)) byStaff.set(name, [])
    byStaff.get(name).push({
      name,
      dateKey,
      status,
      timeIn: r[3],
      timeOut: r[4],
      lateMin: Number(r[5]) || 0,
      otMin: Number(r[6]) || 0,
      undertimeMin: Number(r[7]) || 0,
      lateP: Number(r[8]) || 0,
      otP: Number(r[9]) || 0,
      undertimeP: Number(r[10]) || 0,
    })
  }
  return byStaff
}

function rollupDailyDetail(days, salaryPerDay) {
  let present = 0
  let absent = 0
  let lateMin = 0
  let otMin = 0
  let undertimeMin = 0
  let lateDeduction = 0
  let otPay = 0
  let undertimeDeduction = 0
  const formulaMismatches = []
  for (const d of days) {
    if (d.status === 'present' || d.status === 'open') present += 1
    else if (d.status === 'absent') absent += 1
    lateMin += d.lateMin
    otMin += d.otMin
    undertimeMin += d.undertimeMin
    lateDeduction += d.lateP
    otPay += d.otP
    undertimeDeduction += d.undertimeP
    if (d.status === 'present' && d.timeIn && salaryPerDay) {
      const calc = recomputeDayPeso(salaryPerDay, d.timeIn, d.timeOut)
      const tol = 0.02
      if (Math.abs(calc.lateMin - d.lateMin) > 0.5) {
        formulaMismatches.push({ date: d.dateKey, field: 'lateMin', sheet: d.lateMin, calc: calc.lateMin })
      }
      if (Math.abs(calc.otPay - d.otP) > tol) {
        formulaMismatches.push({ date: d.dateKey, field: 'otPay', sheet: d.otP, calc: calc.otPay })
      }
    }
  }
  return {
    present,
    absent,
    lateMin,
    otMin,
    undertimeMin,
    lateDeduction,
    otPay,
    undertimeDeduction,
    formulaMismatches,
  }
}

function loadEnv() {
  const envPath = [path.join(ROOT, '.env'), path.join(ROOT, '.env.local')].find((p) => fs.existsSync(p))
  if (!envPath) return null
  const out = {}
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (!m) continue
    let v = m[2] ?? ''
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1)
    }
    out[m[1]] = v
  }
  return out.VITE_SUPABASE_URL && out.VITE_SUPABASE_ANON_KEY
    ? { url: out.VITE_SUPABASE_URL.replace(/\/$/, ''), key: out.VITE_SUPABASE_ANON_KEY }
    : null
}

function loadRosterSeedFromRepo() {
  const seedPath = path.join(ROOT, 'src/constants/payrollRosterSeed.ts')
  if (!fs.existsSync(seedPath)) return []
  const text = fs.readFileSync(seedPath, 'utf8')
  const blocks = text.split(/emp\(\{/)
  const out = []
  for (const block of blocks.slice(1)) {
    const firstName = block.match(/firstName:\s*'([^']+)'/)?.[1]
    const middleName = block.match(/middleName:\s*'([^']*)'/)?.[1] || ''
    const lastName = block.match(/lastName:\s*'([^']+)'/)?.[1]
    if (!firstName || !lastName) continue
    const fullName = [firstName, middleName, lastName].filter(Boolean).join(' ')
    const pickNum = (key) => {
      const m = block.match(new RegExp(`${key}:\\s*([\\d.]+)`))
      return m ? Number(m[1]) : 0
    }
    out.push({
      full_name: fullName,
      salary_per_day: pickNum('salaryPerDay'),
      sss_employee: pickNum('sssEmployee'),
      mpf_employee: pickNum('mpfEmployee'),
      pagibig_employee: pickNum('pagibigEmployee'),
      philhealth_employee: pickNum('philhealthEmployee'),
      other_deduction: pickNum('otherDeduction'),
      allowance: pickNum('allowance'),
      branch_label: block.match(/branchLabel:\s*'([^']+)'/)?.[1] || '',
      source: 'payrollRosterSeed.ts',
    })
  }
  return out
}

function compareProfilesToSheet(staff, profiles, source) {
  const rows = []
  for (const s of staff) {
    const p = findProfile(profiles, s.name)
    if (!p) {
      rows.push({ name: s.name, branch: s.branch, match: false, source })
      continue
    }
    const sssMpf = round2(Number(p.sss_employee) + Number(p.mpf_employee))
    rows.push({
      name: s.name,
      branch: s.branch,
      match: true,
      source: p.source || source,
      salaryPerDay: { sheet: s.salaryPerDay, db: Number(p.salary_per_day), ok: Math.abs(Number(p.salary_per_day) - s.salaryPerDay) < 0.01 },
      sssMpf: { sheet: s.sssMpf, db: sssMpf, ok: Math.abs(sssMpf - s.sssMpf) < 0.01 },
      pagibig: { sheet: s.pagibig, db: Number(p.pagibig_employee), ok: Math.abs(Number(p.pagibig_employee) - s.pagibig) < 0.01 },
      philhealth: { sheet: s.philhealth, db: Number(p.philhealth_employee), ok: Math.abs(Number(p.philhealth_employee) - s.philhealth) < 0.01 },
      otherDeduction: {
        sheet: s.otherDeduction,
        db: Number(p.other_deduction || 0),
        ok: Math.abs(Number(p.other_deduction || 0) - s.otherDeduction) < 0.01,
      },
      allowance: {
        sheet: s.allowance,
        db: Number(p.allowance || 0),
        ok: Math.abs(Number(p.allowance || 0) - s.allowance) < 0.01,
      },
      lipaAllZero:
        /lipa/i.test(s.branch) &&
        s.sssMpf === 0 &&
        s.pagibig === 0 &&
        s.philhealth === 0 &&
        s.otherDeduction === 0 &&
        s.allowance === 0,
      lipaProfileMissingStatutory:
        /lipa/i.test(s.branch) &&
        (!p.sss_employee && !p.pagibig_employee && !p.philhealth_employee && !findProfile(profiles, s.name)),
    })
  }
  return rows
}

async function fetchOctoberSalesByBranch(env) {
  const login = await fetch(`${env.url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: env.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: process.env.IMAJICA_HQ_EMAIL || 'imajica-admin@gmail.com',
      password: process.env.IMAJICA_HQ_PASSWORD || 'Imajica123',
    }),
  })
  const tok = await login.json()
  if (!tok.access_token) return { ok: false, error: tok.error || 'login failed' }
  const res = await fetch(`${env.url}/rest/v1/rpc/org_dashboard_sales_by_branch`, {
    method: 'POST',
    headers: {
      apikey: env.key,
      Authorization: `Bearer ${tok.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      p_from: '2026-10-01',
      p_to: '2026-10-31',
      p_today: '2026-10-31',
    }),
  })
  if (!res.ok) return { ok: false, error: await res.text() }
  const data = await res.json()
  const branches = (data.branches || []).map((b) => ({
    branchId: b.branch_id || b.branchId,
    branchName: b.branch_name || b.branchName,
    gross: Number(b.gross ?? b.month_gross ?? 0),
    clinicNet: Number(b.clinic_net ?? b.month_clinic_net ?? 0),
    managerCommission1pct: round2(Number(b.gross ?? 0) * APP_RATES.clinicManagerCommission),
  }))
  return { ok: true, branches, raw: data }
}

async function fetchPayrollProfiles(env) {
  const login = await fetch(`${env.url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: env.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: process.env.IMAJICA_HQ_EMAIL || 'imajica-admin@gmail.com',
      password: process.env.IMAJICA_HQ_PASSWORD || 'Imajica123',
    }),
  })
  const tok = await login.json()
  if (!tok.access_token) return { ok: false, error: tok.error || 'login failed' }
  const res = await fetch(
    `${env.url}/rest/v1/payroll_employee_profiles?select=full_name,salary_per_day,sss_employee,mpf_employee,pagibig_employee,philhealth_employee,other_deduction,allowance,branch_label`,
    {
      headers: { apikey: env.key, Authorization: `Bearer ${tok.access_token}` },
    },
  )
  if (!res.ok) return { ok: false, error: await res.text() }
  return { ok: true, rows: await res.json() }
}

function findProfile(profiles, name) {
  if (!profiles?.length) return null
  return profiles.find((p) => namesLooseMatch(p.full_name, name)) || null
}

function round2(n) {
  return Math.round(n * 100) / 100
}

function analyzeIncentives(staff) {
  const byBranch = new Map()
  for (const s of staff) {
    const key = s.branch || s.section
    if (!byBranch.has(key)) byBranch.set(key, [])
    byBranch.get(key).push(s)
  }
  const duplicates = []
  for (const [branch, rows] of byBranch) {
    const incGroups = new Map()
    for (const r of rows) {
      const k = r.incentives
      if (!k) continue
      if (!incGroups.has(k)) incGroups.set(k, [])
      incGroups.get(k).push(r.name)
    }
    for (const [amount, names] of incGroups) {
      if (names.length > 1) duplicates.push({ branch, incentives: amount, names })
    }
  }
  const mappings = staff.map((s) => {
    const manager = /clinic manager/i.test(s.position)
    return {
      name: s.name,
      branch: s.branch,
      position: s.position,
      excel: {
        incentives: s.incentives,
        productCommission10: s.productCommission10,
        planB: s.planB,
        noLateNoAbsent: s.noLateNoAbsent,
      },
      impliedBases: {
        ifIncentivesIsStaffHalfPercent: s.incentives
          ? round2(s.incentives / APP_RATES.staffSalesCommission)
          : null,
        ifIncentivesIsManagerOnePercent: s.incentives && manager
          ? round2(s.incentives / APP_RATES.clinicManagerCommission)
          : null,
        ifProductColIsTenPercent: s.productCommission10
          ? round2(s.productCommission10 / APP_RATES.excelProductCommissionLabel)
          : null,
      },
      appWouldInclude: {
        staffSalesCommission0_5pct: 'gatherPayslipIncentives — full month paid sales × 0.5%',
        managerCommission1pct: manager ? 'branch paid sales × 1%' : null,
        planB: 'plan_b_incentives table',
        attendance1000: s.noLateNoAbsent === 1000 ? 'eligible in app' : 'not eligible or not linked',
        product10pct: 'NOT IN APP — spreadsheet-only column unless client confirms',
      },
    }
  })
  return { duplicates, mappings }
}

function productTenPercentVerdict() {
  return {
    question: 'Is Excel "product commission 10%" official payroll policy?',
    codebaseFinding:
      'No payroll service applies 10% on products. Staff checkout commission is 0.5% (STAFF_SALES_COMMISSION_RATE). Booking UI has unrelated "Staff 10%" option. staff_positions seed has Aesthetician role rate 0.10 — not wired to this Excel column.',
    recommendation:
      'Treat product commission 10% as legacy spreadsheet / manual column until HR confirms. Do not auto-import without a new rule + migration.',
    clientAction: 'Confirm whether 10% applies to product line items only, all tagged sales, or a manual Plan B–style entry.',
  }
}

async function main() {
  const xlsxPath = process.argv[2]
  const writeIdx = process.argv.indexOf('--write')
  const outPath =
    writeIdx >= 0 ? process.argv[writeIdx + 1] : path.join(ROOT, 'reports', 'payroll-2nd-cut-reconcile.json')

  if (!xlsxPath || !fs.existsSync(xlsxPath)) {
    console.error('Missing xlsx path. Usage: node scripts/reconcile-2nd-cut-payroll.mjs <final.xlsx> [--write out.json]')
    process.exit(1)
  }

  const wb = XLSX.readFile(xlsxPath)
  const payrollRows = XLSX.utils.sheet_to_json(wb.Sheets.Payroll || wb.Sheets[wb.SheetNames[0]], {
    header: 1,
    defval: '',
  })
  const detailRows = XLSX.utils.sheet_to_json(wb.Sheets['Daily Detail'] || wb.Sheets[1], {
    header: 1,
    defval: '',
  })

  const staff = parsePayrollSheet(payrollRows)
  const dailyByStaff = parseDailyDetail(detailRows)
  const scheduleCount = scheduledKeys(PERIOD.from, PERIOD.to).length

  const attendanceDiffs = []
  for (const s of staff) {
    const dayKey = [...dailyByStaff.keys()].find((k) => namesLooseMatch(k, s.name))
    const days = dayKey ? dailyByStaff.get(dayKey) : []
    const rollup = rollupDailyDetail(days, s.salaryPerDay)
    const grossExpected = round2(s.salaryPerDay * s.daysPresent)
    const issues = []
    if (Math.abs(grossExpected - s.gross) > 0.01) {
      issues.push({ field: 'gross', expected: grossExpected, sheet: s.gross })
    }
    if (days.length && rollup.present !== s.daysPresent) {
      issues.push({ field: 'daysPresent', detailRollup: rollup.present, sheet: s.daysPresent })
    }
    if (days.length && Math.abs(rollup.otPay - s.otPay) > 0.05) {
      issues.push({ field: 'otPay', detailRollup: rollup.otPay, sheet: s.otPay })
    }
    if (days.length && Math.abs(rollup.lateMin - s.lateMin) > 0.5) {
      issues.push({ field: 'lateMin', detailRollup: rollup.lateMin, sheet: s.lateMin })
    }
    const dedExpected = round2(
      s.lateDeduction + s.undertimeDeduction + s.sssMpf + s.pagibig + s.philhealth + s.otherDeduction,
    )
    if (Math.abs(dedExpected - s.totalDeductions) > 0.05) {
      issues.push({ field: 'totalDeductions', expected: dedExpected, sheet: s.totalDeductions })
    }
    const netPayExpected = round2(
      s.gross +
        s.otPay +
        s.slVlPay +
        s.incentives +
        s.productCommission10 +
        s.planB +
        s.noLateNoAbsent +
        s.allowance,
    )
    if (Math.abs(netPayExpected - s.netPayIncl) > 0.05) {
      issues.push({ field: 'netPayIncl', expected: netPayExpected, sheet: s.netPayIncl })
    }
    const totalExpected = round2(s.netPayIncl - s.totalDeductions)
    if (Math.abs(totalExpected - s.totalSalary) > 0.05) {
      issues.push({ field: 'totalSalary', expected: totalExpected, sheet: s.totalSalary })
    }
    attendanceDiffs.push({
      name: s.name,
      branch: s.branch,
      dailyDetailLinked: Boolean(dayKey),
      dailyRows: days.length,
      scheduledDaysInPeriod: scheduleCount,
      rollup,
      sheet: {
        daysPresent: s.daysPresent,
        daysAbsent: s.daysAbsent,
        gross: s.gross,
        otPay: s.otPay,
        totalSalary: s.totalSalary,
      },
      issues,
      formulaMismatches: rollup.formulaMismatches.slice(0, 5),
    })
  }

  const env = loadEnv()
  let profileCompare = { loaded: false, note: 'No .env — using roster seed fallback only' }
  const seedProfiles = loadRosterSeedFromRepo()
  profileCompare.rosterSeedCount = seedProfiles.length
  profileCompare.rosterSeedComparison = compareProfilesToSheet(staff, seedProfiles, 'payrollRosterSeed.ts')

  if (env) {
    const fetch = await fetchPayrollProfiles(env)
    if (fetch.ok) {
      profileCompare = {
        ...profileCompare,
        loaded: true,
        liveDb: true,
        count: fetch.rows.length,
        liveDbComparison: compareProfilesToSheet(staff, fetch.rows, 'payroll_employee_profiles'),
      }
    } else {
      profileCompare.liveDbError = fetch.error
    }
  }

  profileCompare.lipaNote =
    'Lipa rows with all-zero statutory in Excel mean Employee Database has no SSS/Pag-IBIG/PhilHealth/other/allowance for those staff in this export. App applies the same: zero until HR fills payroll_employee_profiles (2nd cut only).'

  const report = {
    generatedAt: new Date().toISOString(),
    sourceFile: xlsxPath,
    period: PERIOD,
    cut: '2nd (16–end)',
    appRulesSummary: {
      firstCut: 'basic − late/undertime + OT + SL/VL only',
      secondCut:
        'same attendance for period + full monthly SSS+MPF, Pag-IBIG, PhilHealth, other, allowance, benefits + month-wide incentives',
      shift: 'Tue–Sun 9:45–19:00 Manila; OT after 19:30',
      rates: APP_RATES,
    },
    staffCount: staff.length,
    attendanceReconciliation: {
      withDailyDetail: attendanceDiffs.filter((r) => r.dailyDetailLinked).length,
      withoutDailyDetail: attendanceDiffs.filter((r) => !r.dailyDetailLinked).length,
      dailyDetailNote:
        'Daily Detail sheet in final.xlsx only lists San Mateo staff punches; other branches rely on Payroll summary columns. App compares full punch log from staff_attendance_logs when HR runs Attendance Payroll in the app.',
      rowsWithIssues: attendanceDiffs.filter((r) => r.issues.length > 0),
      allClear: attendanceDiffs.filter((r) => r.issues.length === 0).length,
      details: attendanceDiffs,
    },
    fixedDeductionsReconciliation: profileCompare,
    lipaStatutoryZeros: staff
      .filter((s) => /lipa/i.test(s.branch))
      .map((s) => ({
        name: s.name,
        sheet: { sssMpf: s.sssMpf, pagibig: s.pagibig, philhealth: s.philhealth, other: s.otherDeduction, allowance: s.allowance },
      })),
    incentivesReconciliation: analyzeIncentives(staff),
    october2026SalesForIncentiveCheck: null,
    productCommission10Percent: productTenPercentVerdict(),
  }

  if (env) {
    const sales = await fetchOctoberSalesByBranch(env)
    if (sales.ok) {
      report.october2026SalesForIncentiveCheck = {
        source: 'org_dashboard_sales_by_branch',
        range: { from: '2026-10-01', to: '2026-10-31' },
        branches: sales.branches,
        notes:
          'Compare manager "Incentives" column to managerCommission1pct. Staff 0.5% requires per-employee tagged sales (gatherPayslipIncentives), not branch gross alone.',
      }
      for (const row of report.incentivesReconciliation.mappings) {
        if (!row.impliedBases.ifIncentivesIsManagerOnePercent) continue
        const branchSales = sales.branches.find((b) =>
          namesLooseMatch(b.branchName, row.branch),
        )
        if (branchSales) {
          row.octoberBranchGross = branchSales.gross
          row.appManagerCommission1pct = branchSales.managerCommission1pct
          row.excelVsAppManagerDelta = round2(row.excel.incentives - branchSales.managerCommission1pct)
        }
      }
    } else {
      report.october2026SalesForIncentiveCheck = { ok: false, error: sales.error }
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2))

  console.log('Payroll 2nd-cut reconciliation')
  console.log('Period:', PERIOD.from, 'to', PERIOD.to)
  console.log('Staff rows:', staff.length)
  console.log('Attendance: clear', report.attendanceReconciliation.allClear, 'with issues', report.attendanceReconciliation.rowsWithIssues.length)
  console.log('Profiles from DB:', profileCompare.loaded ? profileCompare.count : 'skipped')
  console.log('Incentive duplicate groups:', report.incentivesReconciliation.duplicates.length)
  console.log('Written:', outPath)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})