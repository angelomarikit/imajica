import { useAuth } from '@/contexts/AuthContext'
import { useBranch } from '@/contexts/BranchContext'
import { resolveClinicBranchId } from '@/services/branchService'
import { HQ_SENTINEL_BRANCH_ID, isBranchScopedStaff } from '@/utils/franchiseAccess'

/**
 * Effective branch filter for list pages.
 * Franchise owners are always locked to user.branchId (never "all").
 */
export function useEffectiveBranchId(): string | 'all' {
  const { user } = useAuth()
  const { selectedBranchId } = useBranch()
  const raw = user?.branchId
  const resolved = resolveClinicBranchId(raw)
  const locked =
    resolved && raw && resolved !== raw && UUID_RE.test(raw) ? raw : resolved || raw
  if (isBranchScopedStaff(user) && locked && locked !== HQ_SENTINEL_BRANCH_ID) {
    return locked
  }
  return selectedBranchId
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Clinic UUID for branch-locked staff (STAFF / Clinic Manager / Branch Marketing).
 * Keep a real assigned UUID. Remapping it to a different clinic id (from a
 * desktop branch cache) makes branch_dashboard_sales_summary return
 * "not allowed for this branch" while the header still says Lipa / Cainta / ….
 */
export function useForcedBranchId(): string | undefined {
  const { user } = useAuth()
  if (!isBranchScopedStaff(user)) return undefined
  const raw = user?.branchId
  if (!raw || raw === HQ_SENTINEL_BRANCH_ID || raw === 'all') return undefined
  const resolved = resolveClinicBranchId(raw)
  if (resolved && resolved !== raw && UUID_RE.test(raw)) return raw
  const id = resolved || raw
  if (!id || id === HQ_SENTINEL_BRANCH_ID || id === 'all') return undefined
  return id
}
