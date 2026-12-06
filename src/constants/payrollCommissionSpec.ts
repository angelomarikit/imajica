/**
 * Branch salary workbook rules (golden: Nov 2026 2nd cut).
 * Keep in sync with HR payroll spreadsheets and payslipCompute export.
 */

/** Branch must reach this paid gross total (Manila month) before % commissions accrue. */
export const BRANCH_COMMISSION_SALES_GATE = 500_000

/**
 * Staff branch commission (workbook):
 * `branchCmCommission ÷ 2 − STAFF_BRANCH_COMMISSION_RATE × Σ absent-day branch gross`
 * where branch CM commission = same 1% peso as Clinic Manager Incentives column.
 * CM/OM rows: staff column = 0.
 */
export const STAFF_BRANCH_COMMISSION_RATE = 0.005

/** @deprecated Use {@link STAFF_BRANCH_COMMISSION_RATE} — kept for existing imports */
export const STAFF_SERVICE_POOL_DAY_RATE = STAFF_BRANCH_COMMISSION_RATE

/** Individual product lines tagged to staff at checkout. */
export const STAFF_PRODUCT_COMMISSION_RATE = 0.1

/**
 * Semi-monthly pay period vs incentive sales window:
 * - Basic pay, late, OT: selected `periodFrom`–`periodTo` only.
 * - Staff 0.5%, product 10%, CM/OM 1%: **full calendar month** containing `periodTo` when 2nd cut (16–end).
 * - Staff 0.5%: half of branch CM 1% amount, minus 0.5% × branch paid gross on each scheduled absent day (SL/VL excluded).
 * - CM 1% / staff base: paid booking `payment` totals (services + packages + products).
 * - Product 10%: clinic-recognized product line totals on staff-tagged paid bookings.
 * - Plan B: manual `plan_b_incentives` per staff/month (not auto from ₱500k).
 */

export type PayrollIncentiveSalesWindow = {
  /** Pay-period dates (attendance/basic). */
  periodFrom: string
  periodTo: string
  /** Sales aggregation for % columns. */
  salesFrom: string
  salesTo: string
}