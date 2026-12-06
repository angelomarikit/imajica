-- Nov 2026 2nd-cut workbook (asd.xlsx): SSS+MPF, Pag-IBIG, PhilHealth per employee (source of truth).

update public.payroll_employee_profiles pep
set
  sss_employee = v.sss_mpf,
  mpf_employee = 0,
  pagibig_employee = v.pagibig,
  philhealth_employee = v.philhealth,
  updated_at = now()
from (values
  ('janiceaguirre014@gmail.com', 900::numeric, 200::numeric, 513.5::numeric),
  ('esmaeldaisy12@gmail.com', 775, 200, 487.5),
  ('sittinuraisat@gmail.com', 775, 200, 487.5),
  ('ynyrnicollebandoquillo@gmail.com', 900, 200, 520.5),
  ('chloe.francisco11@gmail.com', 900, 200, 520.5),
  ('melissagervacio041@gmail.com', 775, 200, 487.5),
  ('hydsreyes1220@gmail.com', 775, 200, 487.5),
  ('annieba560@gmail.com', 775, 200, 487.5),
  ('hendrasukol98@gmail.com', 1000, 200, 585.5),
  ('sapiya.lomodag@imajica.com', 900, 200, 513.5),
  ('imajicasamerah@gmail.com', 1000, 200, 585),
  ('samerah.sandigan@imajica.com', 1000, 200, 585)
) as v(email, sss_mpf, pagibig, philhealth)
where lower(trim(pep.email)) = lower(trim(v.email));

-- Match by payroll profile emails / imajica logins where primary email differs.
update public.payroll_employee_profiles pep
set
  sss_employee = v.sss_mpf,
  mpf_employee = 0,
  pagibig_employee = v.pagibig,
  philhealth_employee = v.philhealth,
  updated_at = now()
from (values
  ('janice.aguirre@imajica.com', 900::numeric, 200::numeric, 513.5::numeric),
  ('noraisa.unayan@imajica.com', 775, 200, 487.5),
  ('sitti.nur.aisa.tan@imajica.com', 775, 200, 487.5),
  ('ynyr.collene.bandoquillo@imajica.com', 900, 200, 520.5),
  ('heidi.reyes@imajica.com', 775, 200, 487.5),
  ('annie.barba@imajica.com', 775, 200, 487.5),
  ('hendra.sandigan@imajica.com', 1000, 200, 585.5),
  ('luzviminda.pasig@imajica.com', 775, 200, 487.5)
) as v(email, sss_mpf, pagibig, philhealth)
where lower(trim(pep.email)) = lower(trim(v.email));

-- Samerah: workbook SSS+MPF is 1000 total (no separate MPF line on sheet).
update public.payroll_employee_profiles
set mpf_employee = 0,
    sss_employee = 1000,
    philhealth_employee = 585,
    pagibig_employee = 200,
    updated_at = now()
where lower(trim(email)) in ('imajicasamerah@gmail.com', 'samerah.sandigan@imajica.com', 'samerahsandigan01@gmail.com');