/**
 * Branch salary workbook rules (golden: Nov 2026 2nd cut).
 * Keep in sync with HR payroll spreadsheets and payslipCompute export.
 */

/** Branch must reach this paid service+product total (Manila month) before % commissions accrue. */
export const BRANCH_COMMISSION_SALES_GATE = 500_000

/** Staff pool: 0.5% of each day’s service+package sales, split among staff present that day (not CM/OM). */
export const STAFF_SERVICE_POOL_DAY_RATE = 0.005

/** Individual product lines tagged to staff at checkout. */
export const STAFF_PRODUCT_COMMISSION_RATE = 0.1

/**
 * Semi-monthly pay period vs incentive sales window:
 * - Basic pay, late, OT: selected `periodFrom`–`periodTo` only.
 * - Staff pool, product 10%, CM/OM 1%: **full calendar month** containing `periodTo` when 2nd cut (16–end).
 * - Exclude `lead_source = Migration` from all sales-based incentives.
 * - Service pool uses clinic-recognized amounts on service + package lines only (not retail product).
 * - Product 10% uses clinic-recognized product line totals on staff-tagged paid bookings.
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