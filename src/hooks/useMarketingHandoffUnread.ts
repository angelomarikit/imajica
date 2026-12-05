import { useEffect, useState } from 'react'
import { useAuth } from '@/contexts/AuthContext'
import {
  fetchMarketingHandoffUnreadCount,
  subscribeMarketingLeads,
} from '@/services/marketingLeadService'
import { isBranchOwner, isTimeclockStaff } from '@/utils/franchiseAccess'

/** Clinic staff / clinic manager who receive Marketing handoffs */
export function canReceiveMarketingHandoffs(role: string | undefined | null): boolean {
  if (!role) return false
  return (
    role === 'SUPER_ADMIN' ||
    role === 'HQ_ADMIN' ||
    role === 'BRANCH_ADMIN' ||
    role === 'RECEPTIONIST' ||
    role === 'STAFF' ||
    role === 'DOCTOR' ||
    role === 'NURSE' ||
    role === 'AESTHETICIAN'
  )
}

const UNREAD_CACHE_MS = 90_000
let sharedUnreadCache: { key: string; at: number; count: number } | null = null
let sharedUnreadInflight: Promise<number> | null = null

async function loadHandoffUnreadCount(branchScope: string | null): Promise<number> {
  const key = branchScope ?? 'all'
  if (
    sharedUnreadCache &&
    sharedUnreadCache.key === key &&
    Date.now() - sharedUnreadCache.at < UNREAD_CACHE_MS
  ) {
    return sharedUnreadCache.count
  }
  if (!sharedUnreadInflight) {
    sharedUnreadInflight = fetchMarketingHandoffUnreadCount(
      branchScope === 'all' ? null : branchScope,
    ).finally(() => {
      sharedUnreadInflight = null
    })
  }
  const count = await sharedUnreadInflight
  sharedUnreadCache = { key, at: Date.now(), count }
  return count
}

export function useMarketingHandoffUnread() {
  const { user } = useAuth()
  const [unread, setUnread] = useState(0)
  const enabled = canReceiveMarketingHandoffs(user?.role)

  useEffect(() => {
    if (!enabled || !user) {
      setUnread(0)
      return
    }
    const branchScope =
      isBranchOwner(user) || isTimeclockStaff(user) ? user.branchId ?? null : 'all'

    async function refresh() {
      try {
        setUnread(await loadHandoffUnreadCount(branchScope))
      } catch {
        setUnread(0)
      }
    }

    void refresh()
    return subscribeMarketingLeads(() => {
      sharedUnreadCache = null
      void refresh()
    })
  }, [enabled, user])

  return { unread, enabled }
}
