-- Expenses must reduce Cash on Hand even when branch_id is a duplicate clinic UUID (common on Pasig PCs).

create or replace function public.branch_expense_cash_day(
  p_branch_id uuid,
  p_day date
)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(e.amount), 0)
  from public.operational_expenses e
  where public.cash_on_hand_branch_id(e.branch_id) = public.cash_on_hand_branch_id(p_branch_id)
    and e.expense_date = p_day
    and e.status = 'active'
    and e.deduct_cash = true
    and e.scope = 'branch';
$$;

comment on function public.branch_expense_cash_day(uuid, date) is
  'Sum active branch expenses marked deduct_cash for the Manila calendar day (canonical clinic id).';

-- Backfill alias branch ids so reports and legacy queries stay aligned.
update public.operational_expenses e
set
  branch_id = public.cash_on_hand_branch_id(e.branch_id),
  updated_at = now()
where e.branch_id is not null
  and e.scope = 'branch'
  and e.branch_id is distinct from public.cash_on_hand_branch_id(e.branch_id);

create or replace function public.refresh_cash_till_after_expense_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_branch uuid;
  v_day date;
  v_today date;
begin
  v_branch := public.cash_on_hand_branch_id(coalesce(new.branch_id, old.branch_id));
  v_day := coalesce(new.expense_date, old.expense_date);
  if v_branch is null or v_day is null then
    return coalesce(new, old);
  end if;
  if tg_op = 'DELETE' then
    if coalesce(old.deduct_cash, false) = false or coalesce(old.scope, 'branch') <> 'branch' then
      return old;
    end if;
  elsif coalesce(new.deduct_cash, false) = false or coalesce(new.scope, 'branch') <> 'branch' then
    return new;
  end if;

  v_today := (timezone('Asia/Manila', now()))::date;
  perform public.refresh_cash_till_days(v_branch, v_day, greatest(v_day, v_today));

  return coalesce(new, old);
end;
$$;

drop trigger if exists operational_expenses_refresh_cash_till on public.operational_expenses;
create trigger operational_expenses_refresh_cash_till
  after insert or update or delete on public.operational_expenses
  for each row
  execute function public.refresh_cash_till_after_expense_change();

-- Client may call after save when trigger is not deployed yet.
create or replace function public.refresh_cash_on_hand_after_expense(
  p_branch_id uuid,
  p_expense_day date
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_branch uuid;
  v_today date;
begin
  if p_branch_id is null or p_expense_day is null then
    return;
  end if;
  if not public.can_read_clinic_branch(p_branch_id) then
    return;
  end if;
  v_branch := public.cash_on_hand_branch_id(p_branch_id);
  v_today := (timezone('Asia/Manila', now()))::date;
  perform public.refresh_cash_till_days(v_branch, p_expense_day, greatest(p_expense_day, v_today));
end;
$$;

grant execute on function public.refresh_cash_on_hand_after_expense(uuid, date) to authenticated;