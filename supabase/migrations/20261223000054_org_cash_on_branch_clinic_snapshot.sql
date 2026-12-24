-- All clinics: same Cash on Branch formula as Lipa (epoch → refresh → register row).
-- Franchise epochs aligned with company clinics (2026-11-13).

insert into public.branch_cash_on_hand_epochs (branch_id, epoch_date)
select b.id, '2026-11-13'::date
from public.branches b
where b.id in (
  '22222222-2222-2222-2222-222222222205'::uuid,
  '22222222-2222-2222-2222-222222222206'::uuid
)
on conflict (branch_id) do update
  set epoch_date = excluded.epoch_date,
      updated_at = now();

comment on function public.refresh_branch_cash_register_days(uuid, date, date) is
  'Rebuild branch_cash_register_days: ending = prior ending + cash_in - doctor_fees_out - expense_cash_out - manual_deductions (legacy manual_deducted + branch_cash_deductions).';

create or replace function public.org_clinic_cash_on_branch_snapshot(
  p_day date default (timezone('Asia/Manila', now()))::date
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  r record;
  v_branch uuid;
  v_start date;
  v_row public.branch_cash_register_days%rowtype;
  v_rows jsonb := '[]'::jsonb;
  v_allowed boolean;
begin
  if p_day is null then
    return jsonb_build_object('ok', false, 'error', 'missing day');
  end if;

  v_allowed := public.is_hq()
    or public.is_people_ops()
    or public.is_operations_manager()
    or public.has_role(array['SUPER_ADMIN', 'HQ_ADMIN']);

  if not v_allowed then
    return jsonb_build_object('ok', false, 'error', 'not allowed');
  end if;

  for r in
    select b.id, b.name, b.code, b.branch_type
    from public.branches b
    where b.status = 'active'
      and b.branch_type in ('company_owned', 'franchise')
    order by
      case b.branch_type when 'company_owned' then 0 else 1 end,
      b.name
  loop
    v_branch := public.cash_on_hand_branch_id(r.id);
    v_start := coalesce(public.cash_on_hand_epoch_date(v_branch), p_day - 90);

    perform public.refresh_branch_cash_register_days(v_branch, v_start, p_day);

    select * into v_row
    from public.branch_cash_register_days t
    where t.branch_id = v_branch
      and t.business_date = p_day;

    v_rows := v_rows || jsonb_build_array(jsonb_build_object(
      'branch_id', v_branch,
      'branch_name', r.name,
      'branch_code', r.code,
      'branch_type', r.branch_type,
      'epoch_date', public.cash_on_hand_epoch_date(v_branch),
      'business_day', p_day,
      'beginning', coalesce((
        select t2.computed_ending
        from public.branch_cash_register_days t2
        where t2.branch_id = v_branch and t2.business_date = p_day - 1
      ), 0),
      'cash_in', coalesce(v_row.cash_in, 0),
      'doctor_fees_out', coalesce(v_row.doctor_fees_out, 0),
      'expense_cash_out', coalesce(v_row.expense_cash_out, 0),
      'manual_deductions', coalesce(v_row.manual_deductions, 0),
      'ending', coalesce(v_row.computed_ending, 0)
    ));
  end loop;

  return jsonb_build_object(
    'ok', true,
    'business_day', p_day,
    'formula',
    'ending = beginning + cash_in - doctor_fees_out - expense_cash_out - manual_deductions',
    'rows', v_rows
  );
end;
$$;

comment on function public.org_clinic_cash_on_branch_snapshot(date) is
  'HQ/OM/HR: refresh and return Cash on Branch ending per active clinic (same rules as Lipa).';

grant execute on function public.org_clinic_cash_on_branch_snapshot(date) to authenticated;