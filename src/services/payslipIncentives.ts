import { isHeadOfficeStaffPerson } from '@/constants/headOfficeStaff'
import {
  ATTENDANCE_INCENTIVE_AMOUNT,
  MILESTONE_PAYOUT_DAY,
  isSecondSemiMonthlyCut,
  milestonePayoutDateKey,
  monthBoundsForPeriod,
  periodIncludesMilestonePayout,
} from '@/constants/payrollIncentives'
import type { AttendancePayrollRow } from '@/services/payrollAttendanceService'
import {
  computeMonthlyAttendanceIncentive,
  resolvePayrollEmployeeUserIds,
} from '@/services/payrollAttendanceService'
import { countApprovedLeaveInPeriod } from '@/services/payrollLeaveService'
import { getLeaveRequestsCache } from '@/services/leaveService'
import { sumPlanBForStaff, listPlanBForStaff } from '@/services/planBIncentiveService'
import {
  computeBranchMilestoneSplit,
  computeClinicManagerCommission,
  computeOperationsManagerCommission,
  computeEmployeeMilestoneShare,
  computeEmployeeStaffServicePoolShare,
  computeEmployeeProductCommission,
  computeStaffServicePoolSharesByUser,
  isExcludedFromMilestoneShare,
  resolveEmployeeMatchNames,
  staffNamesMatch,
} from '@/services/staffCommissionService'
import { isHendraCommissionAccount, listHendraDoctorCommission } from '@/services/salesService'
import { getAccessUsers } from '@/services/userAccessService'
import type { PayslipIncentiveBundle } from '@/services/payslipCompute'
import type { AttendancePunch } from '@/types'

function periodMonthFromRange(from: string, to: string) {
  return (to || from).slice(0, 7)
}

function resolveEmployeeRole(row: AttendancePayrollRow): string | null {
  const emails = new Set(
    [row.employee.email, ...row.employee.matchEmails]
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  )
  const users = getAccessUsers()
  if (row.matchedUserId) {
    const byId = users.find((u) => u.id === row.matchedUserId)
    if (byId?.role) return byId.role
  }
  const match = users.find((u) => emails.has(u.email.trim().toLowerCase()))
  return match?.role ?? null
}

function isClinicManagerForEmployee(row: AttendancePayrollRow): boolean {
  const title = row.employee.jobTitle || ''
  if (/clinic manager|branch manager|branch admin|franchise/i.test(title)) return true
  if (/\bstaff\b/i.test(title) && !/manager/i.test(title)) return false
  const role = resolveEmployeeRole(row)
  if (role === 'BRANCH_ADMIN') return true
  return false
}

function isOperationsManagerForEmployee(row: AttendancePayrollRow): boolean {
  const role = resolveEmployeeRole(row)
  if (role === 'OPERATIONS_MANAGER') return true
  if (
    isHeadOfficeStaffPerson({
      email: row.employee.email,
      emails: row.employee.matchEmails,
      fullName: row.employee.fullName,
    })
  ) {
    return true
  }
  return /operations manager|general manager/i.test(row.employee.jobTitle)
}

function isClinicManagerForPayroll(row: AttendancePayrollRow): boolean {
  if (isOperationsManagerForEmployee(row)) return false
  return isClinicManagerForEmployee(row)
}

/**
 * Gather every incentive line for a payroll row over the selected date range.
 * Staff 0.5% uses the same employee-tagged sales as My Commission & Sales.
 */
export function gatherPayslipIncentives(input: {
  row: AttendancePayrollRow
  periodFrom: string
  periodTo: string
  /** Employee punches — attendance incentive */
  attendancePunches?: AttendancePunch[]
  /** Full branch punches for the period — 2M day-share by Time In */
  branchAttendancePunches?: AttendancePunch[]
}): PayslipIncentiveBundle {
  const {
    row,
    periodFrom,
    periodTo,
    attendancePunches = [],
    branchAttendancePunches = [],
  } = input
  const name = row.employee.fullName
  const branchId = row.employee.branchId
  const periodMonth = periodMonthFromRange(periodFrom, periodTo)
  const secondCut = isSecondSemiMonthlyCut(periodFrom, periodTo)
  // 2nd cut pays the whole month’s commissions/incentives; 1st cut pays none of them
  const salesRange = secondCut
    ? monthBoundsForPeriod(periodTo)
    : { from: periodFrom, to: periodTo }

  const matchNames = resolveEmployeeMatchNames({
    matchedUserId: row.matchedUserId,
    rosterFullName: row.employee.fullName,
    rosterEmails: [row.employee.email, ...row.employee.matchEmails],
  })

  const linkedUserIds = new Set<string>(resolvePayrollEmployeeUserIds(row.employee))
  if (row.matchedUserId) linkedUserIds.add(row.matchedUserId)
  for (const u of getAccessUsers()) {
    if (matchNames.some((n) => n && staffNamesMatch(n, u.fullName))) {
      linkedUserIds.add(u.id)
    }
    const email = u.email.trim().toLowerCase()
    if (
      email &&
      [row.employee.email, ...row.employee.matchEmails]
        .map((e) => e.trim().toLowerCase())
        .includes(email)
    ) {
      linkedUserIds.add(u.id)
    }
  }

  const payrollAbsentDateKeys = new Set(
    row.dayDetails.filter((d) => d.status === 'absent').map((d) => d.dateKey),
  )
  const payrollWorkedDateKeys = new Set(
    row.dayDetails
      .filter((d) => d.status !== 'absent' && d.status !== 'off')
      .map((d) => d.dateKey),
  )

  const salesLeave = countApprovedLeaveInPeriod({
    userIds: [...linkedUserIds],
    employeeName: row.employee.fullName,
    employeeEmail: row.employee.email,
    employeeEmails: [row.employee.email, ...row.employee.matchEmails],
    requests: getLeaveRequestsCache(),
    periodFrom: salesRange.from,
    periodTo: salesRange.to,
  })

  const poolBreakdown = computeStaffServicePoolSharesByUser({
    branchId,
    salesFrom: salesRange.from,
    salesTo: salesRange.to,
    branchPunches: branchAttendancePunches,
  })
  const staffPoolShare = computeEmployeeStaffServicePoolShare({
    branchId,
    salesFrom: salesRange.from,
    salesTo: salesRange.to,
    userId: row.matchedUserId,
    linkedUserIds: [...linkedUserIds],
    branchPunches: branchAttendancePunches,
    leaveDateKeys: salesLeave.leaveDateKeys,
    payrollAbsentDateKeys,
    payrollWorkedDateKeys,
    payrollJobTitle: row.employee.jobTitle,
    incentiveAbsentPeriodFrom: secondCut ? periodFrom : undefined,
  })
  const product = computeEmployeeProductCommission({
    matchNames,
    from: salesRange.from,
    to: salesRange.to,
    branchId,
  })

  const isOperationsManager = isOperationsManagerForEmployee(row)
  const isClinicManager = isClinicManagerForPayroll(row)
  let managerBranchSales = 0
  let managerCommission = 0
  if (isClinicManager) {
    const mgr = computeClinicManagerCommission({
      branchId,
      from: salesRange.from,
      to: salesRange.to,
    })
    managerBranchSales = mgr.branchSales
    managerCommission = mgr.commission
  } else if (isOperationsManager) {
    const mgr = computeOperationsManagerCommission({
      from: salesRange.from,
      to: salesRange.to,
      // OM is org-wide; still honor a clinic-scoped salary view when the row has a branch
      branchId: null,
    })
    managerBranchSales = mgr.branchSales
    managerCommission = mgr.commission
  }

  const milestoneProgress = computeBranchMilestoneSplit({
    branchId,
    periodMonth,
    branchPunches: branchAttendancePunches,
  })
  const milestoneExcluded = isOperationsManager ||
    isExcludedFromMilestoneShare(row.matchedUserId, [...linkedUserIds])
  const milestonePayoutEligible = periodIncludesMilestonePayout(
    periodFrom,
    periodTo,
    periodMonth,
  )
  const rawMilestoneShare = milestoneExcluded
    ? 0
    : computeEmployeeMilestoneShare({
        branchId,
        periodMonth,
        userId: row.matchedUserId,
        linkedUserIds: [...linkedUserIds],
        branchPunches: branchAttendancePunches,
      })
  // Only pay the 2M share on the monthly payout day (30th) — not on the 1st–15th cut
  const milestoneShare =
    milestonePayoutEligible && milestoneProgress.milestoneReached ? rawMilestoneShare : 0

  // Prefer real punches for the monthly ₱1,000 rule. Empty punches must NOT
  // count every past workday as absent (that zeroed incentives for the whole HR table).
  let lateDays = 0
  let absentDays = 0
  let presentDaysForIncentive = row.daysPresent
  if (attendancePunches.length > 0) {
    const att = computeMonthlyAttendanceIncentive(attendancePunches, periodTo)
    lateDays = att.lateDays
    absentDays = att.absentDays
    presentDaysForIncentive = att.presentDays
  } else {
    lateDays = row.lateMinutes > 0 ? 1 : 0
    absentDays = row.daysAbsent
  }
  const attendanceEligible =
    Boolean(row.matchedUserId) &&
    lateDays === 0 &&
    absentDays === 0 &&
    presentDaysForIncentive > 0
  const attendanceIncentive = attendanceEligible ? ATTENDANCE_INCENTIVE_AMOUNT : 0

  const planBRows = listPlanBForStaff({
    staffUserId: row.matchedUserId || undefined,
    staffName: name,
    periodMonth,
  })
  const planBAmount = Math.round(
    sumPlanBForStaff({
      staffUserId: row.matchedUserId || undefined,
      staffName: name,
      periodMonth,
    }) * 100,
  ) / 100
  const planBNotes = planBRows
    .map((r) => r.notes)
    .filter(Boolean)
    .join(' · ')

  const earnsDoctorCommission = isHendraCommissionAccount({
    email: row.employee.email,
    fullName: row.employee.fullName,
    matchEmails: row.employee.matchEmails,
  })
  const doctorSales = earnsDoctorCommission
    ? listHendraDoctorCommission({
        from: salesRange.from,
        to: salesRange.to,
        paidOnly: true,
      })
    : { rows: [], serviceTotal: 0, commission: 0 }

  // 1st cut (1–15): basic ± late/absent/OT only — defer all incentives to 16–end
  if (!secondCut) {
    return {
      staffSalesAmount: poolBreakdown.serviceSales,
      staffSalesCommission: 0,
      staffServicePoolUnallocated: 0,
      commissionGateSales: poolBreakdown.gateSales,
      commissionGatePassed: poolBreakdown.gatePassed,
      staffServiceSales: poolBreakdown.serviceSales,
      productSalesAmount: 0,
      productCommission: 0,
      managerBranchSales,
      managerCommission: 0,
      isClinicManager,
      isOperationsManager,
      milestoneSales: milestoneProgress.milestoneSales,
      milestoneReached: milestoneProgress.milestoneReached,
      milestonePool: milestoneProgress.milestonePool,
      milestoneTeamSize: milestoneProgress.milestoneTeamSize,
      milestoneShare: 0,
      milestoneExcluded,
      milestonePayoutEligible: false,
      milestonePayoutDate: milestonePayoutDateKey(periodMonth),
      milestonePayoutDay: MILESTONE_PAYOUT_DAY,
      attendanceIncentive: 0,
      attendanceEligible: false,
      attendanceLateDays: lateDays,
      attendanceAbsentDays: absentDays,
      planBAmount: 0,
      planBNotes: planBNotes || 'Pass the KPI set by the branch',
      earnsDoctorCommission,
      doctorProcedureSales: doctorSales.serviceTotal,
      doctorCommission: 0,
      incentivesDeferredToSecondCut: true,
    }
  }

  return {
    staffSalesAmount: poolBreakdown.serviceSales,
    staffSalesCommission: staffPoolShare,
    staffServicePoolUnallocated: poolBreakdown.unallocatedPool,
    commissionGateSales: poolBreakdown.gateSales,
    commissionGatePassed: poolBreakdown.gatePassed,
    staffServiceSales: poolBreakdown.serviceSales,
    productSalesAmount: product.productSales,
    productCommission: product.commission,
    managerBranchSales,
    managerCommission,
    isClinicManager,
    isOperationsManager,
    milestoneSales: milestoneProgress.milestoneSales,
    milestoneReached: milestoneProgress.milestoneReached,
    milestonePool: milestoneProgress.milestonePool,
    milestoneTeamSize: milestoneProgress.milestoneTeamSize,
    milestoneShare,
    milestoneExcluded,
    milestonePayoutEligible,
    milestonePayoutDate: milestonePayoutDateKey(periodMonth),
    milestonePayoutDay: MILESTONE_PAYOUT_DAY,
    attendanceIncentive,
    attendanceEligible,
    attendanceLateDays: lateDays,
    attendanceAbsentDays: absentDays,
    planBAmount,
    planBNotes: planBNotes || 'Pass the KPI set by the branch',
    earnsDoctorCommission,
    doctorProcedureSales: doctorSales.serviceTotal,
    doctorCommission: doctorSales.commission,
    incentivesDeferredToSecondCut: false,
  }
}
