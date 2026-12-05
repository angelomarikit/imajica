import type { Branch } from '@/types'

const KEY = 'imajica_branches'
const CHANGE = 'imajica:branches-changed'

/** Real Imajica branch directory (matches Branch Directory list) */
const DIRECTORY_SEED: Branch[] = [
  {
    id: '22222222-2222-2222-2222-222222222201',
    code: 'BR01',
    name: 'San Mateo, Rizal',
    branchType: 'company_owned',
    address: '2F RSJ Building, 67 Gen. Luna St., Ampid 1, San Mateo, Rizal',
    phone: '',
    email: '',
    status: 'active',
    isMain: true,
    treatmentRooms: 0,
    consultationRooms: 0,
    waitingAreas: 0,
    parkingAvailable: false,
    staffCount: 0,
  },
  {
    id: '22222222-2222-2222-2222-222222222202',
    code: 'BR02',
    name: 'Cainta, Rizal',
    branchType: 'company_owned',
    address: 'Unit 2-4 Clean Fuel Felix Station, Felix Ave, San Isidro, Cainta, Rizal',
    phone: '',
    email: '',
    status: 'active',
    isMain: false,
    treatmentRooms: 0,
    consultationRooms: 0,
    waitingAreas: 0,
    parkingAvailable: false,
    staffCount: 0,
  },
  {
    id: '22222222-2222-2222-2222-222222222203',
    code: 'BR03',
    name: 'Pasig City',
    branchType: 'company_owned',
    address: 'F Origin Bldg 9544 C Raymundo Ave., Brgy. Caniogan, Pasig City',
    phone: '',
    email: '',
    status: 'active',
    isMain: false,
    treatmentRooms: 0,
    consultationRooms: 0,
    waitingAreas: 0,
    parkingAvailable: false,
    staffCount: 0,
  },
  {
    id: '22222222-2222-2222-2222-222222222204',
    code: 'BR04',
    name: 'Lipa, Batangas',
    branchType: 'company_owned',
    address: 'Lipa, Batangas',
    phone: '',
    email: '',
    status: 'active',
    isMain: false,
    treatmentRooms: 0,
    consultationRooms: 0,
    waitingAreas: 0,
    parkingAvailable: false,
    staffCount: 0,
  },
  {
    id: '22222222-2222-2222-2222-222222222205',
    code: 'FR01',
    name: 'Dasmariñas, Cavite',
    branchType: 'franchise',
    address: 'Dasmariñas, Cavite',
    phone: '',
    email: '',
    status: 'active',
    isMain: false,
    treatmentRooms: 0,
    consultationRooms: 0,
    waitingAreas: 0,
    parkingAvailable: false,
    staffCount: 0,
  },
  {
    id: '22222222-2222-2222-2222-222222222206',
    code: 'FR02',
    name: 'Bacoor, Cavite',
    branchType: 'franchise',
    address: 'Bacoor, Cavite',
    phone: '',
    email: '',
    status: 'active',
    isMain: false,
    treatmentRooms: 0,
    consultationRooms: 0,
    waitingAreas: 0,
    parkingAvailable: false,
    staffCount: 0,
  },
  {
    id: '22222222-2222-2222-2222-222222222207',
    code: 'WAREHOUSE',
    name: 'Warehouse',
    branchType: 'warehouse',
    address: 'Main Warehouse',
    phone: '',
    email: '',
    status: 'active',
    isMain: false,
    treatmentRooms: 0,
    consultationRooms: 0,
    waitingAreas: 0,
    parkingAvailable: false,
    staffCount: 0,
  },
]

type Stored = Branch & { deleted?: boolean }

/** Seeded clinic ids. A desktop localStorage cache must not hide or duplicate these. */
const SEEDED_CLINIC_IDS = new Set([
  '22222222-2222-2222-2222-222222222201',
  '22222222-2222-2222-2222-222222222202',
  '22222222-2222-2222-2222-222222222203',
  '22222222-2222-2222-2222-222222222204',
  '22222222-2222-2222-2222-222222222205',
  '22222222-2222-2222-2222-222222222206',
])

const CANONICAL_CLINIC_BY_NAME: Record<string, string> = {
  sanmateo: '22222222-2222-2222-2222-222222222201',
  sanmateorizal: '22222222-2222-2222-2222-222222222201',
  cainta: '22222222-2222-2222-2222-222222222202',
  caintarizal: '22222222-2222-2222-2222-222222222202',
  pasig: '22222222-2222-2222-2222-222222222203',
  pasigcity: '22222222-2222-2222-2222-222222222203',
  lipa: '22222222-2222-2222-2222-222222222204',
  lipabatangas: '22222222-2222-2222-2222-222222222204',
  dasma: '22222222-2222-2222-2222-222222222205',
  dasmarinas: '22222222-2222-2222-2222-222222222205',
  dasmarinascavite: '22222222-2222-2222-2222-222222222205',
  bacoor: '22222222-2222-2222-2222-222222222206',
  bacoorcavite: '22222222-2222-2222-2222-222222222206',
}

export function clinicNameKey(name: string | null | undefined): string {
  return (name || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '')
}

export function canonicalClinicIdForName(name: string | null | undefined): string | null {
  const key = clinicNameKey(name)
  return key ? CANONICAL_CLINIC_BY_NAME[key] ?? null : null
}

function emit() {
  window.dispatchEvent(new Event(CHANGE))
}

function readStored(): Stored[] {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as Stored[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeStored(rows: Stored[]) {
  localStorage.setItem(KEY, JSON.stringify(rows))
  emit()
}

export function getBranches(): Branch[] {
  const byId = new Map<string, Branch>()
  for (const b of DIRECTORY_SEED) byId.set(b.id, b)
  for (const b of readStored()) {
    const namedCanonical = canonicalClinicIdForName(b.name)
    // A clinic PC's saved directory was adding a second "Lipa, Batangas"
    // (or Cainta, Pasig, …) under a different id. The dashboard then asked
    // for that id and the server answered "not allowed for this branch".
    if (namedCanonical && namedCanonical !== b.id) continue
    if (b.deleted) {
      if (SEEDED_CLINIC_IDS.has(b.id)) continue
      byId.delete(b.id)
      continue
    }
    if (SEEDED_CLINIC_IDS.has(b.id)) {
      const seed = byId.get(b.id)
      if (seed) {
        byId.set(b.id, {
          ...seed,
          ...b,
          id: seed.id,
          code: seed.code,
          name: seed.name,
          branchType: seed.branchType,
        })
      }
      continue
    }
    byId.set(b.id, b)
  }
  return [...byId.values()].sort((a, b) => a.code.localeCompare(b.code))
}

/** Active clinics only — company-owned + franchise (excludes warehouse / HQ sentinel). */
export function getClinicBranches(): Branch[] {
  return getBranches().filter(
    (b) =>
      b.status === 'active' &&
      b.branchType !== 'warehouse' &&
      b.code !== 'HQ' &&
      b.id !== '00000000-0000-0000-0000-000000000001',
  )
}

/** Short labels used in UI tags / imports → clinic UUID (franchise included). */
const CLINIC_ALIASES: Record<string, string> = {
  'san mateo': '22222222-2222-2222-2222-222222222201',
  'san mateo rizal': '22222222-2222-2222-2222-222222222201',
  br01: '22222222-2222-2222-2222-222222222201',
  cainta: '22222222-2222-2222-2222-222222222202',
  'cainta rizal': '22222222-2222-2222-2222-222222222202',
  br02: '22222222-2222-2222-2222-222222222202',
  pasig: '22222222-2222-2222-2222-222222222203',
  'pasig city': '22222222-2222-2222-2222-222222222203',
  br03: '22222222-2222-2222-2222-222222222203',
  lipa: '22222222-2222-2222-2222-222222222204',
  'lipa batangas': '22222222-2222-2222-2222-222222222204',
  br04: '22222222-2222-2222-2222-222222222204',
  dasma: '22222222-2222-2222-2222-222222222205',
  dasmarinas: '22222222-2222-2222-2222-222222222205',
  'dasmariñas': '22222222-2222-2222-2222-222222222205',
  'dasmariñas cavite': '22222222-2222-2222-2222-222222222205',
  'dasmarinas cavite': '22222222-2222-2222-2222-222222222205',
  fr01: '22222222-2222-2222-2222-222222222205',
  bacoor: '22222222-2222-2222-2222-222222222206',
  'bacoor cavite': '22222222-2222-2222-2222-222222222206',
  fr02: '22222222-2222-2222-2222-222222222206',
}

/** Canonical clinic UUIDs (company-owned + franchise) — used even if local cache hid a branch. */
const CANONICAL_CLINIC_IDS = new Set<string>([
  ...Object.values(CLINIC_ALIASES),
  '22222222-2222-2222-2222-222222222201',
  '22222222-2222-2222-2222-222222222202',
  '22222222-2222-2222-2222-222222222203',
  '22222222-2222-2222-2222-222222222204',
  '22222222-2222-2222-2222-222222222205',
  '22222222-2222-2222-2222-222222222206',
])

/** Resolve a clinic branch UUID for Supabase writes (id, code, alias, or name). */
/**
 * Canonical clinic UUID for Cash on Hand (drawer scope + RPC).
 * Lipa tablets often have a duplicate local branch id — drawer rows must use BR04 seed id.
 */
/** True when appointment row belongs to the same clinic (canonical id), e.g. Pasig BR03. */
export function appointmentMatchesClinicBranch(
  appointment: { branchId?: string | null; branchName?: string | null },
  scopeBranchId: string,
  scopeBranchName?: string | null,
): boolean {
  const scopeCanon = resolveCashOnHandBranchId(scopeBranchId, scopeBranchName)
  if (!scopeCanon) return appointment.branchId === scopeBranchId
  const apptCanon = resolveCashOnHandBranchId(
    appointment.branchId ?? undefined,
    appointment.branchName,
  )
  return apptCanon === scopeCanon || appointment.branchId === scopeBranchId
}

export function resolveCashOnHandBranchId(
  branchId: string | null | undefined,
  branchName?: string | null,
): string | null {
  if (!branchId) return null
  const byLabel = canonicalClinicIdForName(branchName)
  if (byLabel) return byLabel
  if (CANONICAL_CLINIC_IDS.has(branchId)) return branchId
  const named = getBranches().find((b) => b.id === branchId)
  const byStoredName = canonicalClinicIdForName(named?.name)
  if (byStoredName) return byStoredName
  const resolved = resolveClinicBranchId(branchId)
  if (resolved && CANONICAL_CLINIC_IDS.has(resolved)) return resolved
  return resolved || branchId
}

export function resolveClinicBranchId(
  branchIdOrName: string | null | undefined,
): string | null {
  if (!branchIdOrName) return null
  const raw = branchIdOrName.trim()
  if (!raw) return null

  // Known clinic UUID — accept even if localStorage marked the branch deleted/inactive
  if (CANONICAL_CLINIC_IDS.has(raw)) return raw

  const branches = getClinicBranches()
  const byId = branches.find((b) => b.id === raw)
  if (byId) return byId.id
  // Full directory (includes inactive) — still prefer a real clinic row over failing
  const anyById = getBranches().find(
    (b) =>
      b.id === raw &&
      b.branchType !== 'warehouse' &&
      b.code !== 'HQ' &&
      b.id !== '00000000-0000-0000-0000-000000000001',
  )
  if (anyById) return anyById.id

  const byCode = branches.find((b) => b.code.toLowerCase() === raw.toLowerCase())
  if (byCode) return byCode.id
  const needle = raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const alias = CLINIC_ALIASES[needle]
  if (alias) return alias
  const byName = branches.find((b) => {
    const name = b.name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/,/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    const first = name.split(' ')[0]!
    return (
      name === needle ||
      name.includes(needle) ||
      needle.includes(name) ||
      (first.length >= 4 && (needle.includes(first) || first.includes(needle)))
    )
  })
  return byName?.id ?? null
}

export function subscribeBranches(listener: () => void) {
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY) listener()
  }
  window.addEventListener(CHANGE, listener)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(CHANGE, listener)
    window.removeEventListener('storage', onStorage)
  }
}

export function createBranch(input: Omit<Branch, 'id'>): Branch {
  const row: Branch = {
    id: `br-${crypto.randomUUID().slice(0, 8)}`,
    ...input,
  }
  writeStored([...readStored().filter((b) => b.id !== row.id), row])
  return row
}

export function saveBranch(row: Branch) {
  writeStored([...readStored().filter((b) => b.id !== row.id), row])
}

export function setBranchActive(id: string, active: boolean) {
  const found = getBranches().find((b) => b.id === id)
  if (!found) return
  saveBranch({ ...found, status: active ? 'active' : 'inactive' })
}

export const BRANCH_TYPES = [
  { value: 'company_owned', label: 'Company-owned' },
  { value: 'franchise', label: 'Franchise' },
  { value: 'warehouse', label: 'Warehouse' },
] as const
