import { getBranches, resolveClinicBranchId } from '@/services/branchService'
import { deleteClient, getClientById, getClients, registerClient, saveClient, createClientCode } from '@/services/clientService'
import { isSupabaseConfigured, supabase } from '@/lib/supabase'
import type { Appointment, AppointmentStatus } from '@/types'
import { mapBookingAuthError, requireSupabaseSession } from '@/utils/supabaseSession'
import { toUserMessage } from '@/utils/userFacingError'
import { isUuid } from '@/utils/uuid'
import { markSupabaseOp, shouldThrottleSupabaseOp } from '@/utils/supabaseLoadThrottle'

const STORAGE_KEY = 'imajica_appointments'
const CHANGE_EVENT = 'imajica:appointments-changed'
const APPT_CACHE_TTL_MS = 60_000
const APPT_CROSS_TAB_THROTTLE_MS = 60_000

export const APPOINTMENT_SERVER_BUSY = 'SERVER_BUSY'

export type ListAppointmentsOptions = {
  rangeFrom?: string
  rangeTo?: string
  bypassCache?: boolean
}

let remoteAppointmentsCache: {
  key: string
  at: number
  data: Appointment[]
} | null = null

export function invalidateAppointmentsCache() {
  remoteAppointmentsCache = null
}

export function isAppointmentServerBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /SERVER_BUSY|timeout|57014|canceling statement/i.test(msg)
}

function appointmentCacheKey(rangeFrom?: string, rangeTo?: string): string {
  return `${rangeFrom ?? 'default'}|${rangeTo ?? 'default'}`
}

function defaultAppointmentRange(): { rangeFrom: string; rangeTo: string } {
  const now = new Date()
  const rangeFrom = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString()
  const rangeTo = new Date(now.getFullYear(), now.getMonth() + 2, 1).toISOString()
  return { rangeFrom, rangeTo }
}

export function appointmentMonthRange(monthCursor: Date): {
  rangeFrom: string
  rangeTo: string
} {
  const y = monthCursor.getFullYear()
  const m = monthCursor.getMonth()
  return {
    rangeFrom: new Date(y, m, 1).toISOString(),
    rangeTo: new Date(y, m + 1, 1).toISOString(),
  }
}

function isStatementTimeoutError(message: string): boolean {
  return /timeout|57014|canceling statement/i.test(message)
}

export type CreateAppointmentInput = {
  clientId?: string
  clientName: string
  clientEmail?: string
  clientPhone?: string
  branchId: string
  treatmentId?: string
  treatmentName: string
  treatmentName2?: string
  staffId?: string
  staffName?: string
  /** YYYY-MM-DD appointment date */
  date: string
  /** YYYY-MM-DD booking taken date */
  bookingDate?: string
  /** e.g. "09:00 AM" or "14:30" */
  timeLabel: string
  notes?: string
  status?: AppointmentStatus
  clientStatus?: string
  clientTrackingTag?: string
  clinic?: string
  campaignPromo?: string
  promoCode?: string
  downPayment?: number
  leadSource?: string
  /** Override default 60-minute duration (booking checkout start/end) */
  durationMinutes?: number
}

/** Parse "09:00 AM" or "14:30" → { hours, minutes } in 24h */
export function parseTimeLabel(timeLabel: string): { hours: number; minutes: number } {
  const twelve = timeLabel.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i)
  if (twelve) {
    let hours = Number(twelve[1])
    const minutes = Number(twelve[2])
    const period = twelve[3].toUpperCase()
    if (period === 'PM' && hours !== 12) hours += 12
    if (period === 'AM' && hours === 12) hours = 0
    return { hours, minutes }
  }
  const twentyFour = timeLabel.trim().match(/^(\d{1,2}):(\d{2})$/)
  if (twentyFour) {
    return { hours: Number(twentyFour[1]), minutes: Number(twentyFour[2]) }
  }
  return { hours: 9, minutes: 0 }
}

export function toDateKey(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function buildStartEnd(dateKey: string, timeLabel: string, durationMinutes: number) {
  const { hours, minutes } = parseTimeLabel(timeLabel)
  const start = new Date(`${dateKey}T00:00:00`)
  start.setHours(hours, minutes, 0, 0)
  const end = new Date(start.getTime() + durationMinutes * 60_000)
  return {
    startAt: start.toISOString(),
    endAt: end.toISOString(),
  }
}

function readLocal(): Appointment[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as Appointment[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeLocal(items: Appointment[]) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(items))
  invalidateAppointmentsCache()
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

function formatTimeLabel(timeLabel: string): string {
  const { hours, minutes } = parseTimeLabel(timeLabel)
  const period = hours >= 12 ? 'PM' : 'AM'
  const h12 = hours % 12 || 12
  return `${String(h12).padStart(2, '0')}:${String(minutes).padStart(2, '0')} ${period}`
}

/** Find existing client or register a lightweight schedule client. */
export function resolveScheduleClient(input: {
  clientId?: string
  fullName: string
  email?: string
  phone?: string
  branchId: string
  branchName: string
}): { id: string; fullName: string; email?: string; phone?: string } {
  if (input.clientId) {
    const existing = getClients().find((c) => c.id === input.clientId)
    if (existing) {
      const patched = saveClient({
        ...existing,
        email: input.email?.trim() || existing.email,
        phone: input.phone?.trim() || existing.phone,
        preferredBranchId: input.branchId || existing.preferredBranchId,
        preferredBranchName: input.branchName || existing.preferredBranchName,
      })
      return {
        id: patched.id,
        fullName: patched.fullName,
        email: patched.email,
        phone: patched.phone,
      }
    }
  }

  const name = input.fullName.trim()
  const phone = input.phone?.trim() || ''
  const email = input.email?.trim() || ''
  const match = getClients().find((c) => {
    if (phone && c.phone && c.phone.replace(/\D/g, '') === phone.replace(/\D/g, '')) return true
    if (email && c.email && c.email.toLowerCase() === email.toLowerCase()) return true
    return c.fullName.trim().toLowerCase() === name.toLowerCase()
  })
  if (match) {
    const patched = saveClient({
      ...match,
      email: email || match.email,
      phone: phone || match.phone,
      preferredBranchId: input.branchId || match.preferredBranchId,
      preferredBranchName: input.branchName || match.preferredBranchName,
    })
    return {
      id: patched.id,
      fullName: patched.fullName,
      email: patched.email,
      phone: patched.phone,
    }
  }

  const parts = name.split(/\s+/)
  const firstName = parts[0] || name
  const lastName = parts.slice(1).join(' ') || firstName
  const created = registerClient({
    firstName,
    lastName,
    email: email || `${firstName.toLowerCase().replace(/[^a-z0-9]/g, '') || 'client'}@schedule.local`,
    phone: phone || '0000000000',
    dateOfBirth: '',
    gender: 'prefer_not_to_say',
    branchId: input.branchId,
    branchName: input.branchName,
    address: '',
  })
  return {
    id: created.id,
    fullName: created.fullName,
    email: created.email,
    phone: created.phone,
  }
}

const CORE_SELECT_FIELDS = `
  id,
  client_id,
  branch_id,
  treatment_id,
  staff_id,
  room_id,
  start_at,
  end_at,
  duration_minutes,
  status,
  notes,
  price,
  clients ( full_name ),
  branches ( name ),
  treatments ( name ),
  staff ( full_name )
`

const SELECT_FIELDS = `
  id,
  client_id,
  branch_id,
  treatment_id,
  staff_id,
  room_id,
  start_at,
  end_at,
  duration_minutes,
  status,
  notes,
  price,
  booking_date,
  treatment_name,
  treatment_name_2,
  campaign_promo,
  promo_code,
  client_status,
  is_new_client_booking,
  client_tracking_tag,
  client_tracking_tag_team,
  clinic,
  down_payment,
  staff_name,
  lead_source,
  client_phone,
  client_email,
  clients ( full_name ),
  branches ( name ),
  treatments ( name ),
  staff ( full_name )
`

function supabaseErrorMessage(error: { message?: string; details?: string; hint?: string; code?: string }) {
  const raw = [error.message, error.details, error.hint].filter(Boolean).join(' — ') || 'Request failed'
  return toUserMessage(raw, 'Could not save that. Please try again.')
}

async function ensureRemoteBranch(branch: {
  id: string
  name: string
  code: string
  address: string
  isMain?: boolean
  branchType?: string
}): Promise<string> {
  if (!supabase) throw new Error('Supabase is not configured')

  if (isUuid(branch.id)) {
    const { data: byId } = await supabase.from('branches').select('id').eq('id', branch.id).maybeSingle()
    if (byId?.id) return byId.id
  }

  const { data: byCode } = await supabase
    .from('branches')
    .select('id')
    .eq('code', branch.code)
    .maybeSingle()
  if (byCode?.id) return byCode.id

  const payload = {
    id: isUuid(branch.id) ? branch.id : crypto.randomUUID(),
    name: branch.name,
    code: branch.code,
    address: branch.address || branch.name,
    status: 'active' as const,
    is_main: Boolean(branch.isMain),
    branch_type: branch.branchType || 'company_owned',
  }

  const { data, error } = await supabase.from('branches').insert(payload).select('id').single()
  if (!error && data?.id) return data.id

  // Fall back to any clinic branch already in the project
  const { data: fallback } = await supabase
    .from('branches')
    .select('id')
    .eq('status', 'active')
    .neq('code', 'HQ')
    .limit(1)
    .maybeSingle()
  if (fallback?.id) return fallback.id

  throw new Error(
    supabaseErrorMessage(error || { message: 'No clinic branch found. Add a branch in Team → Branches first.' }),
  )
}

/** Find or create remote client for booking / sales (Supabase). Offline returns local shape. */
export async function ensureBookingClient(input: {
  clientId?: string
  fullName: string
  email?: string
  phone?: string
  branchId: string
}): Promise<{ id: string; fullName: string; email?: string; phone?: string }> {
  if (!isSupabaseConfigured || !supabase) {
    const local = getClients().find((c) => c.id === input.clientId)
    const id = input.clientId || local?.id || `cl-${Date.now()}`
    const fullName = input.fullName.trim() || local?.fullName || 'Client'
    const email = input.email?.trim() || local?.email || ''
    const phone = input.phone?.trim() || local?.phone || ''
    persistLocalBookingClient({
      id,
      fullName,
      email,
      phone,
      branchId: input.branchId,
      existing: local,
    })
    return { id, fullName, email: email || undefined, phone: phone || undefined }
  }
  return ensureRemoteClient(input)
}

function persistLocalBookingClient(input: {
  id: string
  fullName: string
  email?: string
  phone?: string
  branchId: string
  existing?: ReturnType<typeof getClientById>
}) {
  const clinicId = resolveClinicBranchId(input.branchId) || input.branchId
  const branch = getBranches().find((b) => b.id === clinicId)
  const byName = getClients().find(
    (c) =>
      c.id !== input.id &&
      c.fullName.trim().toLowerCase() === input.fullName.trim().toLowerCase(),
  )
  const base = input.existing || getClientById(input.id) || byName
  if (byName && byName.id !== input.id) {
    deleteClient(byName.id)
  }
  saveClient({
    id: input.id,
    code: base?.code || `MJ-${input.id.slice(0, 8).toUpperCase()}`,
    fullName: input.fullName || base?.fullName || 'Client',
    email: input.email || base?.email || '',
    phone: input.phone || base?.phone || '',
    dateOfBirth: base?.dateOfBirth || '',
    gender: base?.gender || 'prefer_not_to_say',
    address: base?.address || '',
    preferredBranchId: clinicId || base?.preferredBranchId || '',
    preferredBranchName: branch?.name || base?.preferredBranchName || '',
    status: 'active',
    isVip: base?.isVip ?? false,
    avatarUrl: base?.avatarUrl,
    registeredAt: base?.registeredAt || new Date().toISOString(),
    lastPurchaseAt: base?.lastPurchaseAt,
    lastSaleId: base?.lastSaleId,
    sessionsCount: base?.sessionsCount,
    totalVisits: base?.totalVisits ?? 0,
    totalSpent: base?.totalSpent ?? 0,
    rewardPoints: base?.rewardPoints,
    occupation: base?.occupation,
    middleName: base?.middleName,
    emergencyContactName: base?.emergencyContactName,
    emergencyContactPhone: base?.emergencyContactPhone,
    medicalConcerns: base?.medicalConcerns,
    currentMedications: base?.currentMedications,
    adminNotes: base?.adminNotes,
  })
}

async function ensureRemoteClient(input: {
  clientId?: string
  fullName: string
  email?: string
  phone?: string
  branchId: string
}): Promise<{ id: string; fullName: string; email?: string; phone?: string }> {
  if (!supabase) throw new Error('Supabase is not configured')

  try {
    await requireSupabaseSession()
  } catch (err) {
    throw new Error(mapBookingAuthError(err instanceof Error ? err.message : 'Not signed in'))
  }

  const fullName = input.fullName.trim()
  const email = input.email?.trim() || ''
  const phone = input.phone?.trim() || ''
  const resolvedClinicId = resolveClinicBranchId(input.branchId) || input.branchId
  const branchId = isUuid(resolvedClinicId) ? resolvedClinicId : null
  const clientId = isUuid(input.clientId) ? input.clientId! : null

  const mirror = (id: string, name: string, mail?: string, tel?: string) => {
    persistLocalBookingClient({
      id,
      fullName: name,
      email: mail || email,
      phone: tel || phone,
      branchId: branchId || resolvedClinicId || input.branchId,
      existing: getClientById(id) || getClientById(input.clientId || ''),
    })
    return {
      id,
      fullName: name,
      email: mail || email || undefined,
      phone: tel || phone || undefined,
    }
  }

  // Prefer security-definer RPC (avoids RLS SELECT blind spots on existing clients)
  const { data: rpcData, error: rpcError } = await supabase.rpc('ensure_booking_client', {
    p_full_name: fullName,
    p_email: email || null,
    p_phone: phone || null,
    p_branch_id: branchId,
    p_client_id: clientId,
  })

  if (!rpcError && rpcData) {
    const row = rpcData as Record<string, unknown>
    if (row.ok === true && row.id) {
      return mirror(
        String(row.id),
        String(row.fullName ?? fullName),
        row.email ? String(row.email) : email,
        row.phone ? String(row.phone) : phone,
      )
    }
    if (row.ok === false && row.error) {
      const msg = String(row.error)
      if (!/function|schema cache|not found/i.test(msg)) {
        throw new Error(mapBookingAuthError(msg))
      }
    }
  } else if (rpcError && !/function|schema cache|does not exist|404/i.test(rpcError.message)) {
    throw new Error(mapBookingAuthError(supabaseErrorMessage(rpcError)))
  }

  // Legacy fallback when RPC not applied yet
  if (clientId) {
    const { data } = await supabase
      .from('clients')
      .select('id, full_name, email, phone')
      .eq('id', clientId)
      .maybeSingle()
    if (data?.id) {
      return mirror(data.id, data.full_name, data.email ?? undefined, data.phone ?? undefined)
    }
  }

  if (email) {
    const { data } = await supabase
      .from('clients')
      .select('id, full_name, email, phone')
      .eq('email', email)
      .maybeSingle()
    if (data?.id) {
      return mirror(data.id, data.full_name, data.email ?? undefined, data.phone ?? undefined)
    }
  }

  if (phone) {
    const digits = phone.replace(/\D/g, '')
    const last10 = digits.length >= 10 ? digits.slice(-10) : digits
    const phoneVariants = [
      ...new Set(
        [
          phone,
          last10 ? `0${last10}` : '',
          last10 ? `+63${last10}` : '',
          last10 ? `63${last10}` : '',
        ].filter(Boolean),
      ),
    ]
    for (const variant of phoneVariants) {
      const { data } = await supabase
        .from('clients')
        .select('id, full_name, email, phone')
        .eq('phone', variant)
        .maybeSingle()
      if (data?.id) {
        return mirror(data.id, data.full_name, data.email ?? undefined, data.phone ?? undefined)
      }
    }
    // Digits-contained match (handles spaces / formatting drift)
    if (last10.length >= 10) {
      const { data } = await supabase
        .from('clients')
        .select('id, full_name, email, phone')
        .ilike('phone', `%${last10}%`)
        .limit(1)
        .maybeSingle()
      if (data?.id) {
        return mirror(data.id, data.full_name, data.email ?? undefined, data.phone ?? undefined)
      }
    }
  }

  const id = crypto.randomUUID()
  let { data, error } = await supabase
    .from('clients')
    .insert({
      id,
      code: createClientCode(),
      full_name: fullName,
      email: email || null,
      phone: phone || null,
      preferred_branch_id: branchId,
      gender: 'prefer_not_to_say',
      status: 'active',
    })
    .select('id, full_name, email, phone')
    .single()

  if (error && /clients_code_key/i.test(error.message)) {
    const retry = await supabase
      .from('clients')
      .insert({
        id,
        code: createClientCode(),
        full_name: fullName,
        email: email || null,
        phone: phone || null,
        preferred_branch_id: branchId,
        gender: 'prefer_not_to_say',
        status: 'active',
      })
      .select('id, full_name, email, phone')
      .single()
    data = retry.data
    error = retry.error
  }

  if (error || !data) {
    throw new Error(
      toUserMessage(error?.message, 'Could not add this patient. Please try again.'),
    )
  }

  return mirror(data.id, data.full_name, data.email ?? undefined, data.phone ?? undefined)
}

function buildAppointmentInsertPayload(
  appointment: Appointment,
  remoteClientId: string,
  remoteBranchId: string,
  includeScheduleFields: boolean,
  opts?: { staffFk?: string | null; treatmentFk?: string | null },
) {
  const base = {
    client_id: remoteClientId,
    branch_id: remoteBranchId,
    // Catalog / kiosk / access-user ids are not public.treatments / public.staff rows
    treatment_id: opts?.treatmentFk ?? null,
    staff_id: opts?.staffFk ?? null,
    start_at: appointment.startAt,
    end_at: appointment.endAt,
    duration_minutes: appointment.durationMinutes,
    status: appointment.status,
    notes: appointment.notes ?? null,
    price: appointment.price,
  }
  if (!includeScheduleFields) return base
  return {
    ...base,
    booking_date: appointment.bookingDate ?? null,
    treatment_name: appointment.treatmentName,
    treatment_name_2: appointment.treatmentName2 ?? null,
    campaign_promo: appointment.campaignPromo ?? null,
    promo_code: appointment.promoCode ?? null,
    client_status: appointment.clientStatus ?? null,
    client_tracking_tag: appointment.clientTrackingTag ?? null,
    client_tracking_tag_team: appointment.clientTrackingTag
      ? ('clinic' as const)
      : null,
    clinic: appointment.clinic ?? null,
    down_payment: appointment.downPayment ?? 0,
    staff_name: appointment.staffName ?? null,
    lead_source: appointment.leadSource ?? null,
    client_phone: appointment.clientPhone ?? null,
    client_email: appointment.clientEmail ?? null,
  }
}

/** Only return an id that actually exists in public.staff (booking pickers use access-user UUIDs). */
async function resolveStaffFk(staffId: string | undefined): Promise<string | null> {
  if (!supabase || !isUuid(staffId)) return null
  const { data } = await supabase.from('staff').select('id').eq('id', staffId!).maybeSingle()
  return data?.id ?? null
}

/** Only return an id that actually exists in public.treatments (catalog uses svc-seed-* ids). */
async function resolveTreatmentFk(treatmentId: string | undefined): Promise<string | null> {
  if (!supabase || !isUuid(treatmentId)) return null
  const { data } = await supabase
    .from('treatments')
    .select('id')
    .eq('id', treatmentId!)
    .maybeSingle()
  return data?.id ?? null
}

function mapRpcAppointmentRow(row: Record<string, unknown>): Appointment {
  return {
    id: String(row.id),
    clientId: String(row.client_id),
    clientName: String(row.client_full_name ?? 'Client'),
    clientPhone: row.client_phone ? String(row.client_phone) : undefined,
    clientEmail: row.client_email ? String(row.client_email) : undefined,
    branchId: String(row.branch_id),
    branchName: String(row.branch_name ?? 'Branch'),
    treatmentId: row.treatment_id ? String(row.treatment_id) : '',
    treatmentName:
      String(row.treatment_name || row.treatment_catalog_name || 'Treatment'),
    treatmentName2: row.treatment_name_2 ? String(row.treatment_name_2) : undefined,
    staffId: row.staff_id ? String(row.staff_id) : undefined,
    staffName: row.staff_name
      ? String(row.staff_name)
      : row.staff_full_name
        ? String(row.staff_full_name)
        : undefined,
    roomId: row.room_id ? String(row.room_id) : undefined,
    startAt: String(row.start_at),
    endAt: String(row.end_at),
    durationMinutes: Number(row.duration_minutes) || 60,
    status: row.status as AppointmentStatus,
    clientStatus: row.client_status ? String(row.client_status) : undefined,
    isNewClientBooking:
      row.is_new_client_booking === undefined || row.is_new_client_booking === null
        ? undefined
        : Boolean(row.is_new_client_booking),
    clientTrackingTag: row.client_tracking_tag ? String(row.client_tracking_tag) : undefined,
    clientTrackingTagTeam:
      row.client_tracking_tag_team === 'marketing' || row.client_tracking_tag_team === 'clinic'
        ? row.client_tracking_tag_team
        : undefined,
    bookingDate: row.booking_date ? String(row.booking_date).slice(0, 10) : undefined,
    clinic: row.clinic ? String(row.clinic) : undefined,
    campaignPromo: row.campaign_promo ? String(row.campaign_promo) : undefined,
    promoCode: row.promo_code ? String(row.promo_code) : undefined,
    downPayment: row.down_payment != null ? Number(row.down_payment) : undefined,
    leadSource: row.lead_source ? String(row.lead_source) : undefined,
    notes: row.notes ? String(row.notes) : undefined,
    price: Number(row.price) || 0,
  }
}

async function listAppointmentsFromSupabase(
  options?: ListAppointmentsOptions,
): Promise<Appointment[]> {
  if (!isSupabaseConfigured || !supabase) return []

  const range =
    options?.rangeFrom && options?.rangeTo
      ? { rangeFrom: options.rangeFrom, rangeTo: options.rangeTo }
      : defaultAppointmentRange()

  const rpc = await supabase.rpc('fetch_clinic_appointments', {
    p_from: range.rangeFrom,
    p_to: range.rangeTo,
  })
  if (rpc.error) {
    const rpcMsg = supabaseErrorMessage(rpc.error)
    if (isStatementTimeoutError(rpcMsg)) {
      throw new Error(
        `${APPOINTMENT_SERVER_BUSY}: Scheduling server is busy. Try again in a minute.`,
      )
    }
  }
  if (!rpc.error && Array.isArray(rpc.data)) {
    return rpc.data.map((row) => mapRpcAppointmentRow(row as Record<string, unknown>))
  }

  const primary = await supabase
    .from('appointments')
    .select(SELECT_FIELDS as string)
    .gte('start_at', range.rangeFrom)
    .lt('start_at', range.rangeTo)
    .order('start_at', { ascending: true })

  if (!primary.error) {
    return (primary.data ?? []).map((row) =>
      mapJoinedRowToAppointment(row as unknown as AppointmentJoinedRow),
    )
  }

  const fallback = await supabase
    .from('appointments')
    .select(CORE_SELECT_FIELDS as string)
    .gte('start_at', range.rangeFrom)
    .lt('start_at', range.rangeTo)
    .order('start_at', { ascending: true })

  if (fallback.error) {
    const msg = supabaseErrorMessage(
      fallback.error || primary.error || rpc.error || { message: 'Request failed' },
    )
    if (isStatementTimeoutError(msg)) {
      throw new Error(
        `${APPOINTMENT_SERVER_BUSY}: Scheduling server is busy. Try again in a minute.`,
      )
    }
    throw new Error(msg)
  }
  return (fallback.data ?? []).map((row) =>
    mapJoinedRowToAppointment(row as unknown as AppointmentJoinedRow),
  )
}

function mergeAppointments(local: Appointment[], remote: Appointment[]): Appointment[] {
  const byId = new Map<string, Appointment>()
  for (const a of local) byId.set(a.id, a)
  for (const a of remote) byId.set(a.id, a)
  return [...byId.values()].sort(
    (a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime(),
  )
}

export async function listAppointments(
  options?: ListAppointmentsOptions,
): Promise<Appointment[]> {
  if (isSupabaseConfigured && supabase) {
    const range =
      options?.rangeFrom && options?.rangeTo
        ? { rangeFrom: options.rangeFrom, rangeTo: options.rangeTo }
        : defaultAppointmentRange()
    const key = appointmentCacheKey(range.rangeFrom, range.rangeTo)
    if (
      !options?.bypassCache &&
      remoteAppointmentsCache &&
      remoteAppointmentsCache.key === key &&
      Date.now() - remoteAppointmentsCache.at < APPT_CACHE_TTL_MS
    ) {
      return mergeAppointments(readLocal(), remoteAppointmentsCache.data)
    }
    const throttleKey = `appt:${key}`
    if (
      !options?.bypassCache &&
      shouldThrottleSupabaseOp(throttleKey, APPT_CROSS_TAB_THROTTLE_MS) &&
      remoteAppointmentsCache?.key === key
    ) {
      return mergeAppointments(readLocal(), remoteAppointmentsCache.data)
    }
    if (!options?.bypassCache) {
      markSupabaseOp(throttleKey)
    }
    const remote = await listAppointmentsFromSupabase(options)
    remoteAppointmentsCache = { key, at: Date.now(), data: remote }
    const local = readLocal()
    return mergeAppointments(local, remote)
  }
  return readLocal().sort(
    (a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime(),
  )
}

/** Dashboard widget: today + upcoming week — avoids loading full appointment history. */
export async function listUpcomingAppointments(days = 8): Promise<Appointment[]> {
  const from = new Date()
  from.setHours(0, 0, 0, 0)
  const to = new Date(from)
  to.setDate(to.getDate() + days)
  return listAppointments({
    rangeFrom: from.toISOString(),
    rangeTo: to.toISOString(),
  })
}

export async function listAppointmentsByClient(clientId: string): Promise<Appointment[]> {
  const all = await listAppointments()
  return all.filter((a) => a.clientId === clientId)
}

export async function createAppointment(input: CreateAppointmentInput): Promise<Appointment> {
  const branch = getBranches().find((b) => b.id === input.branchId)
  if (!branch) throw new Error('Select a valid branch')

  const treatmentName = input.treatmentName.trim() || 'Consultation'
  const durationMinutes = Math.max(15, input.durationMinutes ?? 60)
  const timeLabel = formatTimeLabel(input.timeLabel)
  const { startAt, endAt } = buildStartEnd(input.date, timeLabel, durationMinutes)

  if (isSupabaseConfigured && supabase) {
    const remoteBranchId = await ensureRemoteBranch(branch)
    const remoteClient = await ensureRemoteClient({
      clientId: input.clientId,
      fullName: input.clientName,
      email: input.clientEmail,
      phone: input.clientPhone,
      branchId: remoteBranchId,
    })

    const appointment: Appointment = {
      id: `ap-${Date.now()}`,
      clientId: remoteClient.id,
      clientName: remoteClient.fullName,
      clientPhone: input.clientPhone?.trim() || remoteClient.phone,
      clientEmail: input.clientEmail?.trim() || remoteClient.email,
      branchId: remoteBranchId,
      branchName: branch.name,
      treatmentId: input.treatmentId || '',
      treatmentName,
      treatmentName2: input.treatmentName2?.trim() || undefined,
      staffId: input.staffId,
      staffName: input.staffName?.trim() || undefined,
      startAt,
      endAt,
      durationMinutes,
      status: input.status ?? 'pending',
      clientStatus: input.clientStatus?.trim() || 'New',
      clientTrackingTag: input.clientTrackingTag?.trim() || undefined,
      clientTrackingTagTeam: input.clientTrackingTag?.trim() ? 'clinic' : undefined,
      bookingDate: input.bookingDate || toDateKey(new Date()),
      clinic: input.clinic?.trim() || undefined,
      campaignPromo: input.campaignPromo?.trim() || undefined,
      promoCode: input.promoCode?.trim() || undefined,
      downPayment: input.downPayment ?? 0,
      leadSource: input.leadSource?.trim() || undefined,
      notes: input.notes?.trim() || undefined,
      price: input.downPayment ?? 0,
    }

    const staffFk = await resolveStaffFk(input.staffId)
    const treatmentFk = await resolveTreatmentFk(input.treatmentId)

    const insertOnce = async (includeScheduleFields: boolean) => {
      const payload = buildAppointmentInsertPayload(
        appointment,
        remoteClient.id,
        remoteBranchId,
        includeScheduleFields,
        { staffFk, treatmentFk },
      )
      return supabase!
        .from('appointments')
        .insert(payload)
        .select((includeScheduleFields ? SELECT_FIELDS : CORE_SELECT_FIELDS) as string)
        .single()
    }

    let primary = await insertOnce(true)
    if (primary.error) {
      // Retry without schedule columns (older DB) or with FKs cleared after constraint errors
      const isFk =
        /foreign key|not present in table/i.test(primary.error.message || '') ||
        primary.error.code === '23503'
      if (isFk) {
        const payload = buildAppointmentInsertPayload(
          appointment,
          remoteClient.id,
          remoteBranchId,
          true,
          { staffFk: null, treatmentFk: null },
        )
        primary = await supabase!
          .from('appointments')
          .insert(payload)
          .select(SELECT_FIELDS as string)
          .single()
      }
      if (primary.error) {
        primary = await insertOnce(false)
      }
    }

    if (primary.error || !primary.data) {
      throw new Error(supabaseErrorMessage(primary.error || { message: 'Could not save schedule' }))
    }

    const saved = mapJoinedRowToAppointment(primary.data as unknown as AppointmentJoinedRow)
    invalidateAppointmentsCache()
    window.dispatchEvent(new Event(CHANGE_EVENT))
    void import('@/services/marketingLeadService')
      .then(({ syncHandoffOnPatientBooked }) =>
        syncHandoffOnPatientBooked({
          fullName: saved.clientName,
          phone: saved.clientPhone || '',
          clientId: saved.clientId,
          appointmentId: saved.id,
          branchId: saved.branchId,
        }),
      )
      .catch(() => undefined)
    return saved
  }

  const client = resolveScheduleClient({
    clientId: input.clientId,
    fullName: input.clientName,
    email: input.clientEmail,
    phone: input.clientPhone,
    branchId: branch.id,
    branchName: branch.name,
  })

  const appointment: Appointment = {
    id: `ap-${Date.now()}`,
    clientId: client.id,
    clientName: client.fullName,
    clientPhone: input.clientPhone?.trim() || client.phone,
    clientEmail: input.clientEmail?.trim() || client.email,
    branchId: branch.id,
    branchName: branch.name,
    treatmentId: input.treatmentId || '',
    treatmentName,
    treatmentName2: input.treatmentName2?.trim() || undefined,
    staffId: input.staffId,
    staffName: input.staffName?.trim() || undefined,
    startAt,
    endAt,
    durationMinutes,
    status: input.status ?? 'pending',
    clientStatus: input.clientStatus?.trim() || 'New',
    clientTrackingTag: input.clientTrackingTag?.trim() || undefined,
    clientTrackingTagTeam: input.clientTrackingTag ? 'clinic' : undefined,
    bookingDate: input.bookingDate || toDateKey(new Date()),
    clinic: input.clinic?.trim() || undefined,
    campaignPromo: input.campaignPromo?.trim() || undefined,
    promoCode: input.promoCode?.trim() || undefined,
    downPayment: input.downPayment ?? 0,
    leadSource: input.leadSource?.trim() || undefined,
    notes: input.notes?.trim() || undefined,
    price: input.downPayment ?? 0,
  }

  const next = [...readLocal().filter((a) => a.id !== appointment.id), appointment]
  writeLocal(next)
  void import('@/services/marketingLeadService')
    .then(({ syncHandoffOnPatientBooked }) =>
      syncHandoffOnPatientBooked({
        fullName: appointment.clientName,
        phone: appointment.clientPhone || '',
        clientId: appointment.clientId,
        appointmentId: appointment.id,
        branchId: appointment.branchId,
      }),
    )
    .catch(() => undefined)
  return appointment
}

export async function updateAppointmentStatus(
  id: string,
  status: AppointmentStatus,
): Promise<Appointment | null> {
  if (isSupabaseConfigured && supabase) {
    const primary = await supabase
      .from('appointments')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select(SELECT_FIELDS as string)
      .single()

    if (!primary.error && primary.data) {
      invalidateAppointmentsCache()
      window.dispatchEvent(new Event(CHANGE_EVENT))
      const saved = mapJoinedRowToAppointment(primary.data as unknown as AppointmentJoinedRow)
      syncMarketingFromAppointmentStatus(saved, status)
      return saved
    }

    const fallback = await supabase
      .from('appointments')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select(CORE_SELECT_FIELDS as string)
      .single()

    if (fallback.error || !fallback.data) {
      throw new Error(supabaseErrorMessage(fallback.error || primary.error || { message: 'Update failed' }))
    }
    invalidateAppointmentsCache()
    window.dispatchEvent(new Event(CHANGE_EVENT))
    const savedFb = mapJoinedRowToAppointment(fallback.data as unknown as AppointmentJoinedRow)
    syncMarketingFromAppointmentStatus(savedFb, status)
    return savedFb
  }

  const local = readLocal()
  const inLocal = local.find((a) => a.id === id)
  if (!inLocal) return null
  const updated = { ...inLocal, status }
  writeLocal(local.map((a) => (a.id === id ? updated : a)))
  syncMarketingFromAppointmentStatus(updated, status)
  return updated
}

function syncMarketingFromAppointmentStatus(
  appointment: Appointment,
  status: AppointmentStatus,
): void {
  if (status === 'checked_in' || status === 'completed' || status === 'in_progress') {
    void import('@/services/marketingLeadService')
      .then(({ syncHandoffOnShowUp }) =>
        syncHandoffOnShowUp({
          clientId: appointment.clientId,
          fullName: appointment.clientName,
          phone: appointment.clientPhone,
        }),
      )
      .catch(() => undefined)
    return
  }
  if (status === 'cancelled' || status === 'no_show') {
    void import('@/services/marketingLeadService')
      .then(({ syncHandoffOnBookingCancelled }) =>
        syncHandoffOnBookingCancelled({
          clientId: appointment.clientId,
          fullName: appointment.clientName,
          phone: appointment.clientPhone,
          appointmentId: appointment.id,
        }),
      )
      .catch(() => undefined)
  }
}

export function subscribeAppointments(listener: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_KEY) listener()
  }
  window.addEventListener(CHANGE_EVENT, listener)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(CHANGE_EVENT, listener)
    window.removeEventListener('storage', onStorage)
  }
}

export function getBookedDateKeys(appointments: Appointment[]): Set<string> {
  const keys = new Set<string>()
  for (const a of appointments) {
    keys.add(toDateKey(new Date(a.startAt)))
  }
  return keys
}

type JoinedName = { full_name?: string; name?: string } | null

type AppointmentJoinedRow = {
  id: string
  client_id: string
  branch_id: string
  treatment_id: string | null
  staff_id?: string | null
  room_id?: string | null
  start_at: string
  end_at: string
  duration_minutes: number
  status: AppointmentStatus
  notes?: string | null
  price: number
  booking_date?: string | null
  treatment_name?: string | null
  treatment_name_2?: string | null
  campaign_promo?: string | null
  promo_code?: string | null
  client_status?: string | null
  is_new_client_booking?: boolean | null
  client_tracking_tag?: string | null
  client_tracking_tag_team?: string | null
  clinic?: string | null
  down_payment?: number | null
  staff_name?: string | null
  lead_source?: string | null
  client_phone?: string | null
  client_email?: string | null
  clients?: JoinedName | JoinedName[]
  branches?: JoinedName | JoinedName[]
  treatments?: JoinedName | JoinedName[]
  staff?: JoinedName | JoinedName[]
}

function one<T>(value: T | T[] | null | undefined): T | null {
  if (!value) return null
  return Array.isArray(value) ? (value[0] ?? null) : value
}

function mapJoinedRowToAppointment(row: AppointmentJoinedRow): Appointment {
  const client = one(row.clients)
  const branch = one(row.branches)
  const treatment = one(row.treatments)
  const staff = one(row.staff)
  return {
    id: row.id,
    clientId: row.client_id,
    clientName: client?.full_name ?? 'Client',
    clientPhone: row.client_phone ?? undefined,
    clientEmail: row.client_email ?? undefined,
    branchId: row.branch_id,
    branchName: branch?.name ?? 'Branch',
    treatmentId: row.treatment_id ?? '',
    treatmentName: row.treatment_name || treatment?.name || 'Treatment',
    treatmentName2: row.treatment_name_2 ?? undefined,
    staffId: row.staff_id ?? undefined,
    staffName: row.staff_name || staff?.full_name || undefined,
    roomId: row.room_id ?? undefined,
    startAt: row.start_at,
    endAt: row.end_at,
    durationMinutes: row.duration_minutes,
    status: row.status,
    clientStatus: row.client_status ?? undefined,
    isNewClientBooking:
      row.is_new_client_booking == null ? undefined : Boolean(row.is_new_client_booking),
    clientTrackingTag: row.client_tracking_tag ?? undefined,
    clientTrackingTagTeam:
      row.client_tracking_tag_team === 'marketing' || row.client_tracking_tag_team === 'clinic'
        ? row.client_tracking_tag_team
        : undefined,
    bookingDate: row.booking_date ?? undefined,
    clinic: row.clinic ?? undefined,
    campaignPromo: row.campaign_promo ?? undefined,
    promoCode: row.promo_code ?? undefined,
    downPayment: row.down_payment != null ? Number(row.down_payment) : undefined,
    leadSource: row.lead_source ?? undefined,
    notes: row.notes ?? undefined,
    price: Number(row.price),
  }
}
