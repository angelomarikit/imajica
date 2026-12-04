-- Lipa: clinic physical count ₱16,200 (worksheet) vs computed carry ₱15,219 — official close Dec 3, 2026.
-- Requires 20261204000124 + 20261205000125 (day loop + canonical scope).

insert into public.cash_drawer_days (
  scope,
  branch_id,
  date_key,
  confirmed_ending,
  manual_deducted,
  updated_at
)
values (
  '22222222-2222-2222-2222-222222222204',
  '22222222-2222-2222-2222-222222222204'::uuid,
  '2026-12-03'::date,
  16200.00,
  0,
  now()
)
on conflict (scope, date_key) do update
set
  confirmed_ending = 16200.00,
  branch_id = excluded.branch_id,
  updated_at = now();
-- manual_deducted on that day is left unchanged on conflict (only official close is set).