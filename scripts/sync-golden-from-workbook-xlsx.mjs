/**
 * Regenerate src/fixtures/payrollGoldenNov2026SecondCut.json from client workbook .xlsx
 *
 * Usage: node scripts/sync-golden-from-workbook-xlsx.mjs "C:/path/to/asd.xlsx"
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import XLSX from 'xlsx'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const xlsxPath = process.argv[2] || path.join(process.env.USERPROFILE || '', 'Downloads', 'asd.xlsx')

const wb = XLSX.readFile(xlsxPath)
const rows = XLSX.utils.sheet_to_json(wb.Sheets.Payroll, { header: 1, defval: '' })

const sectionFromBranch = (branch) => {
  const b = String(branch).toLowerCase()
  if (b.includes('san mateo')) return 'SAN MATEO'
  if (b.includes('lipa')) return 'LIPA'
  if (b.includes('cainta')) return 'CAINTA'
  if (b.includes('pasig')) return 'PASIG CITY'
  if (b.includes('all')) return 'ALL BRANCHES'
  return String(branch).toUpperCase()
}

const employees = []
let section = ''
for (const r of rows) {
  if (r[0] && !r[1] && !r[3] && String(r[0]).toUpperCase() === String(r[0]) && r[0].length > 2) {
    section = String(r[0]).trim()
    continue
  }
  if (!r[0] || r[0] === 'Staff' || r[0] === 'TOTAL' || typeof r[3] !== 'number') continue
  const staff = String(r[0]).trim()
  const branch = String(r[2]).trim()
  employees.push({
    section: section || sectionFromBranch(branch),
    staff,
    position: String(r[1]).trim(),
    branch,
    salaryPerDay: Number(r[3]),
    daysPresent: Number(r[4]) || 0,
    daysAbsent: Number(r[5]) || 0,
    sl: Number(r[6]) || 0,
    vl: Number(r[7]) || 0,
    slvlPay: Number(r[8]) || 0,
    lateMinutes: Number(r[9]) || 0,
    otMinutes: Number(r[10]) || 0,
    otPay: Number(r[11]) || 0,
    undertimeMinutes: Number(r[12]) || 0,
    grossBasic: Number(r[13]) || 0,
    attendanceIncentive: Number(r[14]) || 0,
    managerIncentives: Number(r[15]) || 0,
    staffServicePool: Number(r[16]) || 0,
    productCommission: typeof r[17] === 'number' ? r[17] : 0,
    planB: Number(r[18]) || 0,
    noLateNoAbsent: Number(r[19]) || 0,
    lateDeduction: Number(r[20]) || 0,
    undertimeDeduction: Number(r[21]) || 0,
    sss: Number(r[22]) || 0,
    pagibig: Number(r[23]) || 0,
    philhealth: Number(r[24]) || 0,
    otherDeduction: Number(r[25]) || 0,
    transpoAllowance: Number(r[26]) || 0,
    secondCut: String(r[27]).toLowerCase().startsWith('y'),
    totalDeductions: Number(r[28]) || 0,
    netPay: Number(r[29]) || 0,
  })
}

const out = {
  sourceFile: path.basename(xlsxPath),
  period: { from: '2026-11-16', to: '2026-11-30' },
  shiftLabel: 'Tue–Sun 9:45 – 19:00',
  reconciliationNotes: [
    'Generated from client workbook — statutory SSS+MPF, Pag-IBIG, PhilHealth are source of truth.',
    'Net Pay in workbook often omits OT while Total Deductions includes statutory.',
  ],
  employees,
}

const dest = path.join(ROOT, 'src', 'fixtures', 'payrollGoldenNov2026SecondCut.json')
fs.writeFileSync(dest, JSON.stringify(out, null, 2) + '\n')
console.log(`Wrote ${employees.length} rows to ${dest}`)