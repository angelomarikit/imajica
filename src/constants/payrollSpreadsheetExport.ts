import { isHeadOfficeStaffPerson } from '@/constants/headOfficeStaff'
import { staffNamesMatch } from '@/services/staffCommissionService'

/** Labels from client payroll workbook (e.g. final.xlsx — 2nd cut roster). */
export type PayrollSpreadsheetLabels = {
  staff: string
  position: string
  branch: string
  /** Row order within the branch section on the client sheet */
  rowOrder: number
}

type PayrollSpreadsheetEntry = PayrollSpreadsheetLabels & {
  /** Emails that identify this row (login, payroll profile, matchEmails). */
  emails: string[]
  /** Extra full-name variants for matching Employee Database / profiles. */
  nameAliases: string[]
}

/** Canonical 20-row roster from the client spreadsheet (Oct/Nov 2nd-cut layout). */
const PAYROLL_SPREADSHEET_EXPORT: PayrollSpreadsheetEntry[] = [
  {
    staff: 'Janice Aguirre',
    position: 'Staff',
    branch: 'San Mateo, Rizal',
    rowOrder: 1,
    emails: ['janiceaguirre014@gmail.com', 'janice.aguirre@imajica.com', 'jadeaguirre47@gmail.com'],
    nameAliases: ['Janice Bagadiong Aguirre', 'Janice B. Aguirre'],
  },
  {
    staff: 'Noraisa Unayan',
    position: 'Staff',
    branch: 'San Mateo, Rizal',
    rowOrder: 2,
    emails: ['esmaeldaisy12@gmail.com', 'noraisa.unayan@imajica.com'],
    nameAliases: ['Noraisa Unayan Esmael'],
  },
  {
    staff: 'Sitti Nur Aisa Tan',
    position: 'Staff',
    branch: 'San Mateo, Rizal',
    rowOrder: 3,
    emails: ['sittinuraisat@gmail.com', 'sitti.nur.aisa.tan@imajica.com'],
    nameAliases: [],
  },
  {
    staff: 'Ynyr Collene Bandoquillo',
    position: 'Clinic Manager',
    branch: 'San Mateo, Rizal',
    rowOrder: 4,
    emails: ['ynyrnicollebandoquillo@gmail.com', 'ynyr.collene.bandoquillo@imajica.com'],
    nameAliases: [],
  },
  {
    staff: 'Allyson Joy Dastala',
    position: 'Staff',
    branch: 'Lipa, Batangas',
    rowOrder: 1,
    emails: [],
    nameAliases: [],
  },
  {
    staff: 'Jizel, Medallada',
    position: 'Staff',
    branch: 'Lipa, Batangas',
    rowOrder: 2,
    emails: [],
    nameAliases: ['Jizel Medallada', 'Jizel Medallada'],
  },
  {
    staff: 'Mariel Wagan',
    position: 'Staff',
    branch: 'Lipa, Batangas',
    rowOrder: 3,
    emails: [],
    nameAliases: [],
  },
  {
    staff: 'Rowella Jean Ronquillo',
    position: 'Staff',
    branch: 'Lipa, Batangas',
    rowOrder: 4,
    emails: [],
    nameAliases: [],
  },
  {
    staff: 'Umairah Sukol',
    position: 'Clinic Manager',
    branch: 'Lipa, Batangas',
    rowOrder: 5,
    emails: [],
    nameAliases: [],
  },
  {
    staff: 'Kerstin Princess Somosera',
    position: 'Staff',
    branch: 'Lipa, Batangas',
    rowOrder: 6,
    emails: [],
    nameAliases: [],
  },
  {
    staff: 'Annie Barba',
    position: 'Staff',
    branch: 'Pasig City',
    rowOrder: 1,
    emails: ['annieba560@gmail.com'],
    nameAliases: [],
  },
  {
    staff: 'Hendra Sandigan',
    position: 'Clinic Manager',
    branch: 'Pasig City',
    rowOrder: 2,
    emails: ['hendrasukol98@gmail.com'],
    nameAliases: [],
  },
  {
    staff: 'Luzviminda De Guzman',
    position: 'Staff',
    branch: 'Pasig City',
    rowOrder: 3,
    emails: [],
    nameAliases: [],
  },
  {
    staff: 'Sapiya Lomodag',
    position: 'Staff',
    branch: 'Pasig City',
    rowOrder: 4,
    emails: ['sapiya.lomodag@imajica.com'],
    nameAliases: [],
  },
  {
    staff: 'Veronica Mayo',
    position: 'Staff',
    branch: 'Pasig City',
    rowOrder: 5,
    emails: ['veronnemay@gmail.com'],
    nameAliases: [],
  },
  {
    staff: 'Catherine Joy Estrera',
    position: 'Staff',
    branch: 'Cainta, Rizal',
    rowOrder: 1,
    emails: [],
    nameAliases: [],
  },
  {
    staff: 'Chloe Renee Francisco',
    position: 'Clinic Manager',
    branch: 'Cainta, Rizal',
    rowOrder: 2,
    emails: ['chloe.francisco11@gmail.com'],
    nameAliases: ['Chloe Francisco'],
  },
  {
    staff: 'Heidi Reyes',
    position: 'Staff',
    branch: 'Cainta, Rizal',
    rowOrder: 3,
    emails: ['hydsreyes1220@gmail.com'],
    nameAliases: ['Heidi Tiamzon Reyes'],
  },
  {
    staff: 'Melissa Gervacio',
    position: 'Staff',
    branch: 'Cainta, Rizal',
    rowOrder: 4,
    emails: ['melissagervacio041@gmail.com'],
    nameAliases: ['Mellisa Gervacio'],
  },
  {
    staff: 'Samerah Sandigan',
    position: 'OM',
    branch: 'all branches',
    rowOrder: 1,
    emails: [
      'imajicasamerah@gmail.com',
      'samerah.sandigan@imajica.com',
      'samerahsandigan01@gmail.com',
    ],
    nameAliases: [],
  },
]

function emailSet(person: { email: string; matchEmails?: string[] }) {
  const set = new Set<string>()
  const add = (e?: string) => {
    const v = (e || '').trim().toLowerCase()
    if (v) set.add(v)
  }
  add(person.email)
  for (const e of person.matchEmails || []) add(e)
  return set
}

function matchesEntry(
  person: { fullName: string; email: string; matchEmails?: string[] },
  entry: PayrollSpreadsheetEntry,
): boolean {
  const emails = emailSet(person)
  for (const e of entry.emails) {
    if (emails.has(e.toLowerCase())) return true
  }
  const names = [entry.staff, ...entry.nameAliases]
  for (const alias of names) {
    if (staffNamesMatch(person.fullName, alias) || staffNamesMatch(alias, person.fullName)) {
      return true
    }
  }
  return false
}

function simplifyPosition(jobTitle: string | undefined): string {
  const t = (jobTitle || '').toLowerCase()
  if (t.includes('general manager') || t.includes('operations')) return 'OM'
  if (t.includes('clinic manager') || t.includes('branch admin')) return 'Clinic Manager'
  return 'Staff'
}

function fallbackBranch(person: {
  fullName: string
  email: string
  matchEmails?: string[]
  branchLabel?: string
}): string {
  if (
    isHeadOfficeStaffPerson({
      email: person.email,
      emails: person.matchEmails,
      fullName: person.fullName,
    })
  ) {
    return 'all branches'
  }
  const label = (person.branchLabel || '').trim()
  if (!label || label.toLowerCase() === 'head office') return label || 'Unassigned'
  if (label === 'San Mateo') return 'San Mateo, Rizal'
  return label
}

/** Resolve Staff / Position / Branch columns to match the client payroll workbook. */
export function payrollSpreadsheetLabels(person: {
  fullName: string
  email: string
  matchEmails?: string[]
  jobTitle?: string
  branchLabel?: string
}): PayrollSpreadsheetLabels {
  for (const entry of PAYROLL_SPREADSHEET_EXPORT) {
    if (matchesEntry(person, entry)) {
      return {
        staff: entry.staff,
        position: entry.position,
        branch: entry.branch,
        rowOrder: entry.rowOrder,
      }
    }
  }
  return {
    staff: person.fullName,
    position: simplifyPosition(person.jobTitle),
    branch: fallbackBranch(person),
    rowOrder: 999,
  }
}

const BRANCH_SECTION_ORDER = ['san mateo', 'lipa', 'pasig', 'cainta'] as const

export function payrollSpreadsheetBranchSortKey(branchLabel: string, staffName?: string): number {
  if (staffName && payrollSpreadsheetLabels({ fullName: staffName, email: '' }).branch === 'all branches') {
    return 100
  }
  const first = (branchLabel || '').split(',')[0]?.trim().toLowerCase() || ''
  const idx = BRANCH_SECTION_ORDER.indexOf(first as (typeof BRANCH_SECTION_ORDER)[number])
  if (idx >= 0) return idx
  if (first.includes('head') || branchLabel.toLowerCase().includes('all branches')) return 100
  return 50
}

export function payrollSpreadsheetRowSortKey(person: {
  fullName: string
  email: string
  matchEmails?: string[]
  jobTitle?: string
  branchLabel?: string
}): number {
  return payrollSpreadsheetLabels(person).rowOrder
}