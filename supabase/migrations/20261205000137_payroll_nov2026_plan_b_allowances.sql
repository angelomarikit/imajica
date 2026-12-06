-- Nov 2026 2nd-cut payroll workbook: Plan B KPI amounts + transport allowances (golden sheet).

-- Transport / food allowance on payroll master (2nd cut only in app payslip/export).
update public.payroll_employee_profiles pep
set allowance = v.amount,
    updated_at = now()
from (values
  ('hendrasukol98@gmail.com', 5000::numeric),
  ('chloe.francisco11@gmail.com', 2000::numeric),
  ('imajicasamerah@gmail.com', 2000::numeric),
  ('samerah.sandigan@imajica.com', 2000::numeric)
) as v(email, amount)
where lower(trim(pep.email)) = lower(trim(v.email));

-- Plan B manual KPI for 2026-11 (idempotent per staff + branch + month).
delete from public.plan_b_incentives
where period_month = '2026-11'
  and staff_user_id in (
    select p.id::text
    from public.profiles p
    where lower(trim(p.email)) in (
      'janiceaguirre014@gmail.com',
      'janice.aguirre@imajica.com',
      'esmaeldaisy12@gmail.com',
      'noraisa.unayan@imajica.com',
      'sittinuraisat@gmail.com',
      'sitti.nur.aisa.tan@imajica.com',
      'annieba560@gmail.com',
      'hendrasukol98@gmail.com',
      'sapiya.lomodag@imajica.com'
    )
  );

insert into public.plan_b_incentives (
  staff_user_id,
  staff_name,
  branch_id,
  branch_name,
  period_month,
  amount,
  notes,
  created_by_user_id,
  created_by_name
)
select
  p.id::text,
  v.staff_name,
  v.branch_id::uuid,
  v.branch_name,
  '2026-11',
  v.amount,
  'Golden workbook Nov 2026 2nd cut',
  coalesce(admin_p.id::text, p.id::text),
  coalesce(admin_p.full_name, 'HR Seed')
from (values
  ('janiceaguirre014@gmail.com', 'Janice Aguirre', '22222222-2222-2222-2222-222222222201', 'San Mateo, Rizal', 2000::numeric),
  ('esmaeldaisy12@gmail.com', 'Noraisa Unayan', '22222222-2222-2222-2222-222222222201', 'San Mateo, Rizal', 2000),
  ('sittinuraisat@gmail.com', 'Sitti Nur Aisa Tan', '22222222-2222-2222-2222-222222222201', 'San Mateo, Rizal', 2000),
  ('annieba560@gmail.com', 'Annie Barba', '22222222-2222-2222-2222-222222222203', 'Pasig City', 2000),
  ('hendrasukol98@gmail.com', 'Hendra Sandigan', '22222222-2222-2222-2222-222222222203', 'Pasig City', 17500),
  ('sapiya.lomodag@imajica.com', 'Sapiya Lomodag', '22222222-2222-2222-2222-222222222203', 'Pasig City', 2000)
) as v(email, staff_name, branch_id, branch_name, amount)
join public.profiles p on lower(trim(p.email)) = lower(trim(v.email))
left join lateral (
  select id, coalesce(nullif(trim(full_name), ''), 'HQ') as full_name
  from public.profiles
  where lower(trim(email)) in ('imajica-admin@gmail.com', 'imajica-admin@imajica.com')
  limit 1
) admin_p on true;