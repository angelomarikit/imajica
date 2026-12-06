/**
 * Nov 2026 2nd-cut statutory deductions from client workbook (asd.xlsx / truth sheet).
 * SSS+MPF column → sssEmployee with mpfEmployee = 0 (combined amount).
 */
export type WorkbookStatutoryRow = {
  sssMpfEmployee: number
  pagibigEmployee: number
  philhealthEmployee: number
}

/** Key = payroll spreadsheet staff label (see payrollSpreadsheetExport). */
export const PAYROLL_NOV_2026_WORKBOOK_STATUTORY: Record<string, WorkbookStatutoryRow> = {
  'Janice Aguirre': { sssMpfEmployee: 900, pagibigEmployee: 200, philhealthEmployee: 513.5 },
  'Noraisa Unayan': { sssMpfEmployee: 775, pagibigEmployee: 200, philhealthEmployee: 487.5 },
  'Sitti Nur Aisa Tan': { sssMpfEmployee: 775, pagibigEmployee: 200, philhealthEmployee: 487.5 },
  'Ynyr Collene Bandoquillo': { sssMpfEmployee: 900, pagibigEmployee: 200, philhealthEmployee: 520.5 },
  'Allyson Joy Dastala': { sssMpfEmployee: 0, pagibigEmployee: 0, philhealthEmployee: 0 },
  'Jizel, Medallada': { sssMpfEmployee: 0, pagibigEmployee: 0, philhealthEmployee: 0 },
  'Rowella Jean Ronquillo': { sssMpfEmployee: 0, pagibigEmployee: 0, philhealthEmployee: 0 },
  'Maria Kristina Cassandra Angeles': { sssMpfEmployee: 0, pagibigEmployee: 0, philhealthEmployee: 0 },
  'Catherine Joy Estrera': { sssMpfEmployee: 775, pagibigEmployee: 200, philhealthEmployee: 487.5 },
  'Chloe Renee Francisco': { sssMpfEmployee: 900, pagibigEmployee: 200, philhealthEmployee: 520.5 },
  'Heidi Reyes': { sssMpfEmployee: 775, pagibigEmployee: 200, philhealthEmployee: 487.5 },
  'Melissa Gervacio': { sssMpfEmployee: 775, pagibigEmployee: 200, philhealthEmployee: 487.5 },
  'Annie Barba': { sssMpfEmployee: 775, pagibigEmployee: 200, philhealthEmployee: 487.5 },
  'Hendra Sandigan': { sssMpfEmployee: 1000, pagibigEmployee: 200, philhealthEmployee: 585.5 },
  'Luzviminda De Guzman': { sssMpfEmployee: 775, pagibigEmployee: 200, philhealthEmployee: 487.5 },
  'Sapiya Lomodag': { sssMpfEmployee: 900, pagibigEmployee: 200, philhealthEmployee: 513.5 },
  'Umairah Sukol': { sssMpfEmployee: 775, pagibigEmployee: 200, philhealthEmployee: 487.5 },
  'Samerah Sandigan': { sssMpfEmployee: 1000, pagibigEmployee: 200, philhealthEmployee: 585 },
}

function normalizePayrollStaffKey(name: string) {
  return name.trim().toLowerCase()
}

export function workbookStatutoryForStaffName(
  fullName: string,
): WorkbookStatutoryRow | undefined {
  const key = normalizePayrollStaffKey(fullName)
  for (const [staff, row] of Object.entries(PAYROLL_NOV_2026_WORKBOOK_STATUTORY)) {
    if (normalizePayrollStaffKey(staff) === key) return row
  }
  return undefined
}

/** Apply workbook SSS+MPF / Pag-IBIG / PhilHealth onto a payroll roster row when listed. */
export function applyWorkbookStatutoryToEmployee<T extends {
  fullName: string
  sssEmployee: number
  mpfEmployee: number
  pagibigEmployee: number
  philhealthEmployee: number
}>(employee: T): T {
  const truth = workbookStatutoryForStaffName(employee.fullName)
  if (!truth) return employee
  return {
    ...employee,
    sssEmployee: truth.sssMpfEmployee,
    mpfEmployee: 0,
    pagibigEmployee: truth.pagibigEmployee,
    philhealthEmployee: truth.philhealthEmployee,
  }
}