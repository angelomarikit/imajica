import { applyWorkbookStatutoryToEmployee } from '@/constants/payrollNov2026WorkbookStatutory'
import {
  PAYROLL_DEFAULT_SHIFT,
  STANDARD_WORK_HOURS_PER_DAY,
  monthlyBasicSalary,
  type PayrollRosterEmployee,
} from '@/constants/payrollRosterSeed'
import {
  ATTENDANCE_INCENTIVE_AMOUNT as ATTENDANCE_INCENTIVE_AMOUNT_CONST,
  OVERTIME_START_HOUR,
  OVERTIME_START_MINUTE,
  isSecondSemiMonthlyCut,
} from '@/constants/payrollIncentives'
import {
  buildAttendanceSessions,
  listAttendanceForBranches,
  listAttendanceForUsers,
  manilaDateKey,
  type AttendanceSession,
} from '@/services/attendanceService'
import type { AttendancePunch } from '@/types'
import { getAccessUsers } from '@/services/userAccessService'
import { staffNamesMatch } from '@/services/staffCommissionService'
import { isHeadOfficeStaffPerson } from '@/constants/headOfficeStaff'
import { BRANCH_IDS, HQ_SENTINEL_BRANCH_ID } from '@/constants/teamAccountsSeed'
import {
  getMergedPayrollRoster,
  listPayrollProfilesForHr,
  type PayrollProfileRecord,
} from '@/services/payrollProfileService'
import {
  countApprovedLeaveInPeriod,
  findPayrollLeaveAdjustment,
  leaveYear,
  listLeaveRequests,
  preloadPayrollLeaveAdjustments,
} from '@/services/payrollLeaveService'

export const ATTENDANCE_INCENTIVE_AMOUNT = ATTENDANCE_INCENTIVE_AMOUNT_CONST

const MANILA_TZ = 'Asia/Manila'

function normalizeName(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase()
}

/** Minutes from midnight in Asia/Manila for an ISO timestamp. */
export function manilaMinutesOfDay(iso: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: MANILA_TZ,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(iso))
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0)
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0)
  return hour * 60 + minute
}

export function scheduledMinutesPerDay(): number {
  const start = PAYROLL_DEFAULT_SHIFT.startHour * 60 + PAYROLL_DEFAULT_SHIFT.startMinute
  const end = PAYROLL_DEFAULT_SHIFT.endHour * 60 + PAYROLL_DEFAULT_SHIFT.endMinute
  return Math.max(1, end - start)
}

/** Paid workday minutes for late/undertime money formula (8 hours). */
export function paidWorkMinutesPerDay(): number {
  return STANDARD_WORK_HOURS_PER_DAY * 60
}

/**
 * Late deduction rate per minute:
 * (Daily Wage ÷ 8 working hours ÷ 60) × minutes late
 */
export function latePerMinuteRate(salaryPerDay: number): number {
  return salaryPerDay / paidWorkMinutesPerDay()
}

/**
 * Benefits, allowance, statutory, incentives & commission pay on the 2nd cut (16–end).
 * 1st cut (1–15) is pure basic − late/absent + OT only.
 */
export function shouldApplyMonthlyBenefits(periodFrom: string, periodTo: string): boolean {
  return isSecondSemiMonthlyCut(periodFrom, periodTo)
}

/** @deprecated alias — use isSecondSemiMonthlyCut from payrollIncentives */
export function isIncentivePayoutCut(periodFrom: string, periodTo: string): boolean {
  return isSecondSemiMonthlyCut(periodFrom, periodTo)
}

export function isScheduledWorkday(dateKey: string): boolean {
  const d = new Date(`${dateKey}T12:00:00+08:00`)
  const weekday = d.getUTCDay() // Manila noon → correct weekday
  return (PAYROLL_DEFAULT_SHIFT.workWeekdays as readonly number[]).includes(weekday)
}

/** Inclusive Manila date keys that are scheduled workdays (Tue–Sun). */
export function scheduledDateKeys(from: string, to: string): string[] {
  const keys: string[] = []
  const cursor = new Date(`${from}T12:00:00+08:00`)
  const end = new Date(`${to}T12:00:00+08:00`)
  while (cursor <= end) {
    const key = manilaDateKey(cursor)
    if (isScheduledWorkday(key)) keys.push(key)
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return keys
}

export type PayrollDayDetail = {
  dateKey: string
  status: 'present' | 'absent' | 'open' | 'off' | 'leave_sl' | 'leave_vl'
  timeIn: string | null
  timeOut: string | null
  lateMinutes: number
  undertimeMinutes: number
  overtimeMinutes: number
  lateDeduction: number
  undertimeDeduction: number
  overtimePay: number
  hours: number | null
}

export type AttendancePayrollRow = {
  employee: PayrollRosterEmployee
  matchedUserId: string | null
  daysScheduled: number
  daysPresent: number
  daysAbsent: number
  daysOpen: number
  lateMinutes: number
  undertimeMinutes: number
  overtimeMinutes: number
  /** Sick leave days paid this period (1 day = 1 full daily rate) */
  sickLeaveDays: number
  /** Vacation leave days paid this period */
  vacationLeaveDays: number
  /** (SL + VL) × salary/day */
  leavePay: number
  /** True when HR saved a manual SL/VL override for this period */
  leaveManualOverride: boolean
  /** daysPresent × salary/day */
  grossPay: number
  lateDeduction: number
  undertimeDeduction: number
  overtimePay: number
  absenceDeduction: number
  /** Prorated monthly statutory — 2nd cut only */
  sssDeduction: number
  pagibigDeduction: number
  philhealthDeduction: number
  otherDeduction: number
  /** Allowance — 2nd cut only (full monthly, not split) */
  allowance: number
  /** Full monthly itemized benefits — applied only on 2nd semi-monthly cut */
  benefitsDeduction: number
  benefitsAppliedThisPeriod: boolean
  /** True when period is 16–end (incentives / commission / allowance cut) */
  isSecondCut: boolean
  statutoryTotal: number
  attendanceDeductions: number
  totalDeductions: number
  netPay: number
  mbs: number
  dayDetails: PayrollDayDetail[]
  sessions: AttendanceSession[]
}

/**
 * Every login / kiosk account that belongs to this roster employee.
 * Staff often have both a team email and an @imajica.com kiosk email with different UUIDs —
 * attendance punches live on one of them; we must include all.
 */
/** Login/kiosk user ids for a payroll roster row (same logic as timeclock matching). */
export function resolvePayrollEmployeeUserIds(employee: PayrollRosterEmployee): string[] {
  const users = getAccessUsers()
  const emails = new Set(
    [employee.email, ...employee.matchEmails].map(normalizeEmail).filter(Boolean),
  )
  const ids = new Set<string>()

  for (const u of users) {
    const email = normalizeEmail(u.email)
    if (email && emails.has(email)) ids.add(u.id)
    if (staffNamesMatch(employee.fullName, u.fullName)) ids.add(u.id)
  }

  // Legacy first+last fallback (kept for odd directory spellings)
  if (ids.size === 0) {
    const target = normalizeName(employee.fullName)
    const targetParts = target.split(' ').filter(Boolean)
    for (const u of users) {
      const n = normalizeName(u.fullName)
      if (n === target) {
        ids.add(u.id)
        continue
      }
      const parts = n.split(' ').filter(Boolean)
      if (parts.length < 2 || targetParts.length < 2) continue
      if (
        parts[0] === targetParts[0] &&
        parts[parts.length - 1] === targetParts[targetParts.length - 1]
      ) {
        ids.add(u.id)
      }
    }
  }

  return [...ids]
}

/** Prefer the account that actually punched in this period (kiosk UUID over unused team UUID). */
function pickPrimaryUserId(userIds: string[], punches: AttendancePunch[]): string | null {
  if (!userIds.length) return null
  let best = userIds[0]!
  let bestCount = -1
  for (const id of userIds) {
    const count = punches.reduce((n, p) => (p.userId === id ? n + 1 : n), 0)
    if (count > bestCount) {
      bestCount = count
      best = id
    }
  }
  return best
}

function computeDay(
  dateKey: string,
  session: AttendanceSession | undefined,
  salaryPerDay: number,
): PayrollDayDetail {
  if (!isScheduledWorkday(dateKey)) {
    return {
      dateKey,
      status: 'off',
      timeIn: null,
      timeOut: null,
      lateMinutes: 0,
      undertimeMinutes: 0,
      overtimeMinutes: 0,
      lateDeduction: 0,
      undertimeDeduction: 0,
      overtimePay: 0,
      hours: null,
    }
  }
  if (!session) {
    return {
      dateKey,
      status: 'absent',
      timeIn: null,
      timeOut: null,
      lateMinutes: 0,
      undertimeMinutes: 0,
      overtimeMinutes: 0,
      lateDeduction: 0,
      undertimeDeduction: 0,
      overtimePay: 0,
      hours: null,
    }
  }

  const scheduleStart =
    PAYROLL_DEFAULT_SHIFT.startHour * 60 + PAYROLL_DEFAULT_SHIFT.startMinute
  const scheduleEnd = PAYROLL_DEFAULT_SHIFT.endHour * 60 + PAYROLL_DEFAULT_SHIFT.endMinute
  // OT clock: after 7:30 PM only. Pay = (daily basic ÷ 480) × OT minutes
  const overtimeStart = OVERTIME_START_HOUR * 60 + OVERTIME_START_MINUTE
  const perMinute = latePerMinuteRate(salaryPerDay)

  const inMin = manilaMinutesOfDay(session.timeIn.punchedAt)
  const lateMinutes = Math.max(0, inMin - scheduleStart)

  let undertimeMinutes = 0
  let overtimeMinutes = 0
  if (session.timeOut) {
    const outMin = manilaMinutesOfDay(session.timeOut.punchedAt)
    undertimeMinutes = Math.max(0, scheduleEnd - outMin)
    overtimeMinutes = Math.max(0, outMin - overtimeStart)
  }

  const lateDeduction = Math.round(lateMinutes * perMinute * 100) / 100
  const undertimeDeduction = Math.round(undertimeMinutes * perMinute * 100) / 100
  const overtimePay = Math.round(overtimeMinutes * perMinute * 100) / 100

  return {
    dateKey,
    status: session.timeOut ? 'present' : 'open',
    timeIn: session.timeIn.punchedAt,
    timeOut: session.timeOut?.punchedAt ?? null,
    lateMinutes,
    undertimeMinutes,
    overtimeMinutes,
    lateDeduction,
    undertimeDeduction,
    overtimePay,
    hours: session.hours,
  }
}

function buildRow(
  employee: PayrollRosterEmployee,
  punches: AttendancePunch[],
  from: string,
  to: string,
  leaveOpts?: {
    leaveDateKeys?: Map<string, 'sick' | 'vacation'>
    sickLeaveDays?: number
    vacationLeaveDays?: number
    leaveManualOverride?: boolean
  },
): AttendancePayrollRow {
  const matchedIds = resolvePayrollEmployeeUserIds(employee)
  const idSet = new Set(matchedIds)
  const userPunches = matchedIds.length
    ? punches.filter((p) => idSet.has(p.userId))
    : []
  const matchedUserId = pickPrimaryUserId(matchedIds, userPunches)
  const sessions = buildAttendanceSessions(userPunches)
  const byDate = new Map<string, AttendanceSession>()
  for (const s of sessions) {
    // Prefer completed session if multiple
    const prev = byDate.get(s.dateKey)
    if (!prev || (!prev.timeOut && s.timeOut)) byDate.set(s.dateKey, s)
  }

  const leaveDateKeys = leaveOpts?.leaveDateKeys || new Map<string, 'sick' | 'vacation'>()
  const scheduleKeys = scheduledDateKeys(from, to)
  const dayDetails = scheduleKeys.map((key) => {
    const session = byDate.get(key)
    const leaveKind = leaveDateKeys.get(key)
    // On leave with no punch → paid leave day (not absent)
    if (leaveKind && !session) {
      return {
        dateKey: key,
        status: leaveKind === 'sick' ? ('leave_sl' as const) : ('leave_vl' as const),
        timeIn: null,
        timeOut: null,
        lateMinutes: 0,
        undertimeMinutes: 0,
        overtimeMinutes: 0,
        lateDeduction: 0,
        undertimeDeduction: 0,
        overtimePay: 0,
        hours: null,
      }
    }
    return computeDay(key, session, employee.salaryPerDay)
  })

  const daysPresent = dayDetails.filter((d) => d.status === 'present' || d.status === 'open').length
  let daysAbsent = dayDetails.filter((d) => d.status === 'absent').length
  const daysOpen = dayDetails.filter((d) => d.status === 'open').length
  const lateMinutes = dayDetails.reduce((sum, d) => sum + d.lateMinutes, 0)
  const undertimeMinutes = dayDetails.reduce((sum, d) => sum + d.undertimeMinutes, 0)
  const overtimeMinutes = dayDetails.reduce((sum, d) => sum + d.overtimeMinutes, 0)
  const lateDeduction = dayDetails.reduce((sum, d) => sum + d.lateDeduction, 0)
  const undertimeDeduction = dayDetails.reduce((sum, d) => sum + d.undertimeDeduction, 0)
  const overtimePay = dayDetails.reduce((sum, d) => sum + d.overtimePay, 0)

  // Auto from approved filings (date-tagged) — HR manual override replaces totals
  const autoSl = dayDetails.filter((d) => d.status === 'leave_sl').length
  const autoVl = dayDetails.filter((d) => d.status === 'leave_vl').length
  const leaveManualOverride = Boolean(leaveOpts?.leaveManualOverride)
  const sickLeaveDays = leaveManualOverride
    ? Math.max(0, Number(leaveOpts?.sickLeaveDays) || 0)
    : autoSl
  const vacationLeaveDays = leaveManualOverride
    ? Math.max(0, Number(leaveOpts?.vacationLeaveDays) || 0)
    : autoVl

  // Manual days beyond dated filings: convert remaining absences into paid leave
  if (leaveManualOverride) {
    const extra = Math.max(0, sickLeaveDays + vacationLeaveDays - (autoSl + autoVl))
    daysAbsent -= Math.min(daysAbsent, extra)
  }

  const leavePay = Math.round((sickLeaveDays + vacationLeaveDays) * employee.salaryPerDay * 100) / 100
  const absenceDeduction = daysAbsent * employee.salaryPerDay
  const grossPay = daysPresent * employee.salaryPerDay

  const scheduledCount = scheduleKeys.length
  const isSecondCut = shouldApplyMonthlyBenefits(from, to)
  // 1st cut (1–15): pure basic − late/undertime + OT + SL/VL. No statutory / allowance / benefits.
  // 2nd cut (16–end): full monthly statutory, allowance, benefits (not prorated across cuts).
  const sssDeduction = isSecondCut
    ? Math.round((employee.sssEmployee + employee.mpfEmployee) * 100) / 100
    : 0
  const pagibigDeduction = isSecondCut
    ? Math.round((employee.pagibigEmployee || 0) * 100) / 100
    : 0
  const philhealthDeduction = isSecondCut
    ? Math.round((employee.philhealthEmployee || 0) * 100) / 100
    : 0
  const otherDeduction = isSecondCut
    ? Math.round((employee.otherDeduction || 0) * 100) / 100
    : 0
  const allowance = isSecondCut
    ? Math.round((employee.allowance || 0) * 100) / 100
    : 0
  const benefitsAppliedThisPeriod = isSecondCut
  const benefitsMonthly = (employee.benefits ?? []).reduce(
    (s, b) => s + Math.max(0, Number(b.monthlyCost) || 0),
    0,
  )
  const benefitsDeduction = benefitsAppliedThisPeriod
    ? Math.round(benefitsMonthly * 100) / 100
    : 0
  const statutoryTotal = sssDeduction + pagibigDeduction + philhealthDeduction + otherDeduction
  const attendanceDeductions = lateDeduction + undertimeDeduction + absenceDeduction
  const totalDeductions =
    statutoryTotal + lateDeduction + undertimeDeduction + benefitsDeduction
  // Absences reduce gross (not paid) — SL/VL pay at full daily rate
  const netPay = Math.max(
    0,
    Math.round((grossPay + overtimePay + leavePay + allowance - totalDeductions) * 100) / 100,
  )

  return {
    employee,
    matchedUserId,
    daysScheduled: scheduledCount,
    daysPresent,
    daysAbsent,
    daysOpen,
    lateMinutes,
    undertimeMinutes,
    overtimeMinutes,
    sickLeaveDays,
    vacationLeaveDays,
    leavePay,
    leaveManualOverride,
    grossPay,
    lateDeduction,
    undertimeDeduction,
    overtimePay,
    absenceDeduction,
    sssDeduction,
    pagibigDeduction,
    philhealthDeduction,
    otherDeduction,
    allowance,
    benefitsDeduction,
    benefitsAppliedThisPeriod,
    isSecondCut,
    statutoryTotal,
    attendanceDeductions,
    totalDeductions: totalDeductions + absenceDeduction,
    netPay,
    mbs: monthlyBasicSalary(employee.salaryPerDay),
    dayDetails,
    sessions,
  }
}

/** Clinics + Head Office (OM / org-wide staff punches for All Salary). */
const ALL_CLINIC_BRANCH_IDS = [...Object.values(BRANCH_IDS), HQ_SENTINEL_BRANCH_ID]

function profileToRosterEmployee(p: PayrollProfileRecord): PayrollRosterEmployee {
  return applyWorkbookStatutoryToEmployee({
    id: p.id,
    firstName: p.firstName,
    middleName: p.middleName,
    lastName: p.lastName,
    fullName: p.fullName,
    email: p.email,
    matchEmails: p.matchEmails,
    gender: p.gender,
    birthDate: p.birthDate,
    civilStatus: p.civilStatus,
    phone: p.phone,
    address: p.address,
    emergencyContact: p.emergencyContact,
    emergencyRelationship: p.emergencyRelationship,
    emergencyPhone: p.emergencyPhone,
    dateHired: p.dateHired,
    employmentStatus: p.employmentStatus,
    jobTitle: p.jobTitle,
    branchLabel: p.branchLabel,
    branchId: p.branchId,
    shiftLabel: p.shiftLabel,
    salaryPerDay: p.salaryPerDay,
    tin: p.tin,
    pagibigNo: p.pagibigNo,
    philhealthNo: p.philhealthNo,
    sssNo: p.sssNo,
    sssEmployee: p.sssEmployee,
    mpfEmployee: p.mpfEmployee,
    pagibigEmployee: p.pagibigEmployee,
    philhealthEmployee: p.philhealthEmployee,
    sssEmployer: p.sssEmployer,
    mpfEmployer: p.mpfEmployer,
    ecEmployer: p.ecEmployer,
    pagibigEmployer: p.pagibigEmployer,
    philhealthEmployer: p.philhealthEmployer,
    otherDeduction: p.otherDeduction,
    allowance: p.allowance,
    benefits: p.benefits ?? [],
  })
}

/**
 * Build attendance-based payroll over a Manila date range.
 * Roster = Branches Accounts ∪ Staff list (attendance roles only) — no orphan seed rows.
 * Gross = present days × salary/day; late/undertime from shift vs punches; statutory prorated.
 */
export async function computeAttendancePayroll(
  from: string,
  to: string,
  opts?: { branchIds?: string[] },
): Promise<AttendancePayrollRow[]> {
  const scopeIds =
    opts?.branchIds?.length ? opts.branchIds : ALL_CLINIC_BRANCH_IDS
  const allowed = new Set(scopeIds)
  const year = Number(from.slice(0, 4)) || leaveYear()
  const [branchPunches, profiles, leaveRequests] = await Promise.all([
    listAttendanceForBranches(scopeIds, from, to),
    listPayrollProfilesForHr(),
    listLeaveRequests({ status: 'approved', year }),
  ])
  await preloadPayrollLeaveAdjustments()

  let roster = profiles
    .filter((p) => p.status !== 'inactive')
    .map(profileToRosterEmployee)

  if (opts?.branchIds?.length) {
    const punchUserIds = new Set(
      branchPunches.filter((p) => allowed.has(p.branchId)).map((p) => p.userId),
    )
    const headOfficeScope = allowed.has(HQ_SENTINEL_BRANCH_ID)
    roster = roster.filter((e) => {
      if (e.branchId && allowed.has(e.branchId)) return true
      // OM / Head Office tagged (Samerah): Branch Salary + Head Office Salary (org-wide), not single-clinic pages
      if (
        headOfficeScope &&
        isHeadOfficeStaffPerson({
          email: e.email,
          emails: e.matchEmails,
          fullName: e.fullName,
        })
      ) {
        return true
      }
      const ids = resolvePayrollEmployeeUserIds(e)
      return ids.some((id) => punchUserIds.has(id))
    })
  }

  // Head Office / OM punches may live on HQ *or* a clinic — load by person so salary matches attendance
  const headOfficeUserIds = new Set<string>()
  for (const e of roster) {
    if (
      !isHeadOfficeStaffPerson({
        email: e.email,
        emails: e.matchEmails,
        fullName: e.fullName,
      })
    ) {
      continue
    }
    for (const id of resolvePayrollEmployeeUserIds(e)) headOfficeUserIds.add(id)
  }
  let punches = branchPunches
  if (headOfficeUserIds.size) {
    const byUser = await listAttendanceForUsers([...headOfficeUserIds], from, to)
    const seen = new Set(branchPunches.map((p) => p.id))
    punches = [...branchPunches]
    for (const p of byUser) {
      if (seen.has(p.id)) continue
      seen.add(p.id)
      punches.push(p)
    }
  }

  return roster
    .map((employee) => {
      const userIds = resolvePayrollEmployeeUserIds(employee)
      const emails = [employee.email, ...employee.matchEmails]
      const auto = countApprovedLeaveInPeriod({
        userIds,
        employeeName: employee.fullName,
        employeeEmail: employee.email,
        employeeEmails: emails,
        requests: leaveRequests,
        periodFrom: from,
        periodTo: to,
      })
      let overrideAlt = findPayrollLeaveAdjustment({
        userId: employee.id,
        matchKey: employee.email,
        email: employee.email,
        periodFrom: from,
        periodTo: to,
      })
      if (!overrideAlt) {
        for (const em of emails) {
          const key = em.trim().toLowerCase()
          if (!key) continue
          overrideAlt = findPayrollLeaveAdjustment({
            matchKey: key,
            email: key,
            periodFrom: from,
            periodTo: to,
          })
          if (overrideAlt) break
        }
      }
      if (
        !overrideAlt &&
        employee.fullName.toLowerCase().includes('veronica')
      ) {
        overrideAlt = findPayrollLeaveAdjustment({
          matchKey: 'veronnemay@gmail.com',
          periodFrom: from,
          periodTo: to,
        })
      }

      return buildRow(employee, punches, from, to, {
        leaveDateKeys: auto.leaveDateKeys,
        sickLeaveDays: overrideAlt?.sickDays,
        vacationLeaveDays: overrideAlt?.vacationDays,
        leaveManualOverride: Boolean(overrideAlt),
      })
    })
    .sort((a, b) => a.employee.fullName.localeCompare(b.employee.fullName))
}

export function getPayrollRoster(): PayrollRosterEmployee[] {
  return getMergedPayrollRoster()
}

export type MonthlyAttendanceIncentive = {
  monthFrom: string
  monthTo: string
  monthLabel: string
  /** ₱1000 when no lates and no absences in the month (through today) */
  amount: number
  eligible: boolean
  lateDays: number
  absentDays: number
  presentDays: number
  scheduledDaysSoFar: number
}

/**
 * Monthly perfect-attendance incentive for one staff account.
 * Uses the same shift rules as payroll (Tue–Sun, late after 9:45 AM).
 * Future scheduled days (and today with no punch yet) are not counted as absences.
 */
export function computeMonthlyAttendanceIncentive(
  punches: AttendancePunch[],
  /** Any YYYY-MM-DD in the month to evaluate (Date also accepted) */
  monthAnchorDate: string | Date,
  asOfDateKey = manilaDateKey(),
): MonthlyAttendanceIncentive {
  const anchor =
    typeof monthAnchorDate === 'string'
      ? monthAnchorDate
      : manilaDateKey(monthAnchorDate)
  const [y, m] = anchor.split('-').map(Number)
  const year = y || Number(asOfDateKey.slice(0, 4))
  const month = m || Number(asOfDateKey.slice(5, 7))
  const monthFrom = `${year}-${String(month).padStart(2, '0')}-01`
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const monthTo = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
  const evalTo = asOfDateKey < monthTo ? asOfDateKey : monthTo

  const monthLabel = new Intl.DateTimeFormat('en-PH', {
    month: 'long',
    year: 'numeric',
    timeZone: MANILA_TZ,
  }).format(new Date(`${monthFrom}T12:00:00+08:00`))

  const sessions = buildAttendanceSessions(punches)
  const byDate = new Map<string, AttendanceSession>()
  for (const s of sessions) {
    const prev = byDate.get(s.dateKey)
    if (!prev || (!prev.timeOut && s.timeOut)) byDate.set(s.dateKey, s)
  }

  const scheduleKeys = scheduledDateKeys(monthFrom, evalTo)
  const scheduleStart =
    PAYROLL_DEFAULT_SHIFT.startHour * 60 + PAYROLL_DEFAULT_SHIFT.startMinute

  let lateDays = 0
  let absentDays = 0
  let presentDays = 0

  for (const key of scheduleKeys) {
    const session = byDate.get(key)
    if (!session) {
      // Don't mark today as absent until the day is over
      if (key < asOfDateKey) absentDays += 1
      continue
    }
    presentDays += 1
    const inMin = manilaMinutesOfDay(session.timeIn.punchedAt)
    if (inMin > scheduleStart) lateDays += 1
  }

  const eligible = lateDays === 0 && absentDays === 0
  return {
    monthFrom,
    monthTo,
    monthLabel,
    amount: eligible ? ATTENDANCE_INCENTIVE_AMOUNT : 0,
    eligible,
    lateDays,
    absentDays,
    presentDays,
    scheduledDaysSoFar: scheduleKeys.length,
  }
}

