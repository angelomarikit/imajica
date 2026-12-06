import golden from '@/fixtures/payrollGoldenNov2026SecondCut.json'
import type { PayslipIncentiveBundle } from '@/services/payslipCompute'

export type GoldenPayrollEmployee = (typeof golden.employees)[number]

export const PAYROLL_GOLDEN_NOV_2026 = golden

/** Minimal bundle from golden workbook numbers (for export-column parity tests). */
export function goldenIncentiveBundle(e: GoldenPayrollEmployee): PayslipIncentiveBundle {
  return {
    staffSalesAmount: 0,
    staffSalesCommission: e.staffServicePool,
    staffServicePoolUnallocated: 0,
    commissionGateSales: 0,
    commissionGatePassed: e.staffServicePool > 0 || e.managerIncentives > 0,
    staffServiceSales: 0,
    productSalesAmount: 0,
    productCommission: e.productCommission,
    managerBranchSales: 0,
    managerCommission: e.managerIncentives,
    isClinicManager: e.position.toLowerCase().includes('manager'),
    isOperationsManager: e.position === 'OM',
    milestoneSales: 0,
    milestoneReached: false,
    milestonePool: 0,
    milestoneTeamSize: 0,
    milestoneShare: 0,
    milestoneExcluded: false,
    milestonePayoutEligible: false,
    milestonePayoutDate: '',
    milestonePayoutDay: 5,
    attendanceIncentive: e.attendanceIncentive,
    attendanceEligible: e.attendanceIncentive > 0,
    attendanceLateDays: e.lateMinutes > 0 ? 1 : 0,
    attendanceAbsentDays: e.daysAbsent,
    planBAmount: e.planB,
    planBNotes: '',
    earnsDoctorCommission: false,
    doctorProcedureSales: 0,
    doctorCommission: 0,
    incentivesDeferredToSecondCut: false,
  }
}

export function goldenEmployeeByName(name: string): GoldenPayrollEmployee | undefined {
  const key = name.trim().toLowerCase()
  return golden.employees.find((e) => e.staff.trim().toLowerCase() === key)
}

/**
 * Workbook “Net Pay” column — often sums incentive columns + basic + transpo ± late/UT,
 * and may omit OT or statutory vs app payslip net.
 */
export function workbookStyleNetPay(e: GoldenPayrollEmployee): number {
  const positive =
    e.grossBasic +
    e.slvlPay +
    e.attendanceIncentive +
    e.managerIncentives +
    e.staffServicePool +
    e.productCommission +
    e.planB +
    e.noLateNoAbsent +
    e.otPay +
    e.transpoAllowance
  return Math.round((positive - e.lateDeduction - e.undertimeDeduction) * 100) / 100
}