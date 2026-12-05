-- Repair: live DB applied COH RPCs that call cash_on_hand_branch_id before 20261205000125 ran.
-- Postgres error 42883: function public.cash_on_hand_branch_id(uuid) does not exist

create or replace function public.cash_on_hand_branch_id(p_branch_id uuid)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(public.canonical_clinic_id(p_branch_id), p_branch_id);
$$;

comment on function public.cash_on_hand_branch_id(uuid) is
  'Map desktop duplicate clinic UUIDs to canonical seed id for Cash on Hand.';

grant execute on function public.cash_on_hand_branch_id(uuid) to authenticated;

create or replace function public.cash_drawer_scope(p_branch_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select public.cash_on_hand_branch_id(p_branch_id)::text;
$$;

grant execute on function public.cash_drawer_scope(uuid) to authenticated;