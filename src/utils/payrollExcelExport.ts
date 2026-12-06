import {
  payrollSpreadsheetBranchSortKey,
  payrollSpreadsheetLabels,
  payrollSpreadsheetRowSortKey,
} from '@/constants/payrollSpreadsheetExport'
import type { PayslipIncentiveBundle } from '@/services/payslipCompute'
import type { AttendancePayrollRow } from '@/services/payrollAttendanceService'

export type PayrollExportIncentives = {
  bundle: PayslipIncentiveBundle
  /** Manager + 2M share + doctor fee (matches “Incentives” on client sheet) */
  incentivesColumn: number
  /** Staff 0.5% service day-pool share */
  staffServicePoolColumn: number
  /** Staff 10% product commission */
  productCommissionColumn: number
  planB: number
  noLateNoAbsent: number
  totalIncentivePay: number
}

function round2(n: number) {
  return Math.round(n * 100) / 100
}

export function splitIncentivesForExport(bundle: PayslipIncentiveBundle): PayrollExportIncentives {
  const incentivesColumn = round2(
    (bundle.managerCommission || 0) +
      (bundle.milestoneShare || 0) +
      (bundle.doctorCommission || 0),
  )
  const staffServicePoolColumn = round2(bundle.staffSalesCommission || 0)
  const productCommissionColumn = round2(bundle.productCommission || 0)
  const planB = round2(bundle.planBAmount || 0)
  const noLateNoAbsent = round2(bundle.attendanceIncentive || 0)
  const totalIncentivePay = round2(
    incentivesColumn + staffServicePoolColumn + productCommissionColumn + planB + noLateNoAbsent,
  )
  return {
    bundle,
    incentivesColumn,
    staffServicePoolColumn,
    productCommissionColumn,
    planB,
    noLateNoAbsent,
    totalIncentivePay,
  }
}

/** Same take-home as Branch Salary UI (basic net after deductions + all incentive columns). */
export function payrollNetWithIncentives(
  row: AttendancePayrollRow,
  inc: PayrollExportIncentives,
): number {
  return round2(row.netPay + inc.totalIncentivePay)
}

export function payrollMoneyColumns(
  row: AttendancePayrollRow,
  inc: PayrollExportIncentives,
): {
  totalDeductions: number
  netPayInclOtIncentives: number
  totalSalaryWithDeductions: number
} {
  const totalDeductions = round2(
    row.lateDeduction +
      row.undertimeDeduction +
      row.statutoryTotal +
      (row.benefitsDeduction || 0),
  )
  const netPayInclOtIncentives = payrollNetWithIncentives(row, inc)
  return {
    totalDeductions,
    netPayInclOtIncentives,
    totalSalaryWithDeductions: netPayInclOtIncentives,
  }
}

const EXPORT_HEADERS = [
  'Staff',
  'Position',
  'Branch',
  'Salary/Day',
  'Days Present',
  'Days Absent',
  'SL',
  'VL',
  'SL/VL Pay',
  'Late (min)',
  'OT (min)',
  'OT Pay',
  'Undertime (min)',
  'Gross (basic)',
  'attendance incentives',
  'Incentives',
  'staff commission 0.5% (services + products)',
  'product commission(10%)',
  'Plan B Incentives',
  'no late no absent incentives',
  'Late Deduction',
  'Undertime Deduction',
  'SSS+MPF',
  'Pag-IBIG',
  'PhilHealth',
  'Other Deduction',
  'Transpo allowance / Food Allowance',
  '2nd Cut?',
  'Total Deductions',
  'Net Pay (incl. OT + incentives)',
  'Total Salary (With Deductions)',
] as const

function exportTotalsRow(label: string, amount: number): (string | number)[] {
  const row: (string | number)[] = Array.from({ length: EXPORT_HEADERS.length }, () => '')
  row[0] = label
  row[EXPORT_HEADERS.length - 1] = round2(amount)
  return row
}

function branchSectionTitle(branchLabel: string): string {
  const first = (branchLabel || 'Branch').split(',')[0]?.trim() || 'Branch'
  return first.toUpperCase()
}

function dataRow(
  row: AttendancePayrollRow,
  inc: PayrollExportIncentives,
  money: ReturnType<typeof payrollMoneyColumns>,
): (string | number)[] {
  const e = row.employee
  const sheet = payrollSpreadsheetLabels({
    fullName: e.fullName,
    email: e.email,
    matchEmails: e.matchEmails,
    jobTitle: e.jobTitle,
    branchLabel: e.branchLabel,
  })
  return [
    sheet.staff,
    sheet.position,
    sheet.branch,
    e.salaryPerDay,
    row.daysPresent,
    row.daysAbsent,
    row.sickLeaveDays || 0,
    row.vacationLeaveDays || 0,
    row.leavePay || 0,
    row.lateMinutes,
    row.overtimeMinutes || 0,
    round2(row.overtimePay || 0),
    row.undertimeMinutes,
    row.grossPay,
    inc.noLateNoAbsent,
    inc.incentivesColumn,
    inc.staffServicePoolColumn,
    inc.productCommissionColumn,
    inc.planB,
    0,
    round2(row.lateDeduction),
    round2(row.undertimeDeduction),
    round2(row.sssDeduction),
    round2(row.pagibigDeduction),
    round2(row.philhealthDeduction),
    round2(row.otherDeduction || 0),
    round2(row.allowance || 0),
    row.isSecondCut ? 'Yes' : 'No',
    money.totalDeductions,
    money.netPayInclOtIncentives,
    money.totalSalaryWithDeductions,
  ]
}

export function buildPayrollSheetRows(
  items: Array<{ row: AttendancePayrollRow; inc: PayrollExportIncentives }>,
  meta: { from: string; to: string; shiftLabel: string },
): (string | number)[][] {
  const out: (string | number)[][] = [
    ['Period', `${meta.from} to ${meta.to}`],
    ['Shift', meta.shiftLabel],
    [],
  ]

  const byBranch = new Map<string, typeof items>()
  for (const item of items) {
    const e = item.row.employee
    const key = payrollSpreadsheetLabels({
      fullName: e.fullName,
      email: e.email,
      matchEmails: e.matchEmails,
      jobTitle: e.jobTitle,
      branchLabel: e.branchLabel,
    }).branch
    if (!byBranch.has(key)) byBranch.set(key, [])
    byBranch.get(key)!.push(item)
  }

  const branchKeys = [...byBranch.keys()].sort((a, b) => {
    const ka = payrollSpreadsheetBranchSortKey(a)
    const kb = payrollSpreadsheetBranchSortKey(b)
    if (ka !== kb) return ka - kb
    return a.localeCompare(b)
  })
  let organizationNet = 0
  for (const branchKey of branchKeys) {
    const group = [...byBranch.get(branchKey)!].sort((a, b) => {
      const oa = payrollSpreadsheetRowSortKey({
        fullName: a.row.employee.fullName,
        email: a.row.employee.email,
        matchEmails: a.row.employee.matchEmails,
        jobTitle: a.row.employee.jobTitle,
        branchLabel: a.row.employee.branchLabel,
      })
      const ob = payrollSpreadsheetRowSortKey({
        fullName: b.row.employee.fullName,
        email: b.row.employee.email,
        matchEmails: b.row.employee.matchEmails,
        jobTitle: b.row.employee.jobTitle,
        branchLabel: b.row.employee.branchLabel,
      })
      if (oa !== ob) return oa - ob
      return a.row.employee.fullName.localeCompare(b.row.employee.fullName)
    })
    const sectionFromSheet = payrollSpreadsheetLabels({
      fullName: group[0]?.row.employee.fullName || '',
      email: group[0]?.row.employee.email || '',
      matchEmails: group[0]?.row.employee.matchEmails,
      branchLabel: group[0]?.row.employee.branchLabel,
    }).branch
    const sectionTitle =
      sectionFromSheet === 'all branches'
        ? 'ALL BRANCHES'
        : branchSectionTitle(sectionFromSheet || branchKey)
    out.push([sectionTitle])
    out.push([...EXPORT_HEADERS])
    let branchTotal = 0
    for (const item of group) {
      const money = payrollMoneyColumns(item.row, item.inc)
      branchTotal += money.totalSalaryWithDeductions
      out.push(dataRow(item.row, item.inc, money))
    }
    out.push(exportTotalsRow('BRANCH TOTAL', branchTotal))
    organizationNet = round2(organizationNet + branchTotal)
    out.push([])
  }
  if (items.length > 0) {
    out.push(exportTotalsRow('NET PAYROLL (matches Branch Salary UI)', organizationNet))
  }
  return out
}