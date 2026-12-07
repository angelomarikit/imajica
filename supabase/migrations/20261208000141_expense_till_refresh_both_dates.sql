-- Rebuild till for both old and new expense_date when an expense is moved between days.

create or replace function public.refresh_cash_till_after_expense_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_branch uuid;
  v_from date;
  v_to date;
  v_today date;
  v_new_day date;
  v_old_day date;
begin
  v_branch := public.cash_on_hand_branch_id(coalesce(new.branch_id, old.branch_id));
  if v_branch is null then
    return coalesce(new, old);
  end if;

  v_today := (timezone('Asia/Manila', now()))::date;
  v_new_day := coalesce(new.expense_date, old.expense_date);
  v_old_day := coalesce(old.expense_date, new.expense_date);

  if tg_op = 'DELETE' then
    if coalesce(old.deduct_cash, false) = false or coalesce(old.scope, 'branch') <> 'branch' then
      return old;
    end if;
    v_from := least(v_old_day, v_today);
    v_to := greatest(v_old_day, v_today);
  elsif tg_op = 'UPDATE' then
    if coalesce(old.deduct_cash, false) = false
       and coalesce(new.deduct_cash, false) = false then
      return new;
    end if;
    if coalesce(old.scope, 'branch') <> 'branch'
       and coalesce(new.scope, 'branch') <> 'branch' then
      return new;
    end if;
    v_from := least(coalesce(v_new_day, v_old_day), coalesce(v_old_day, v_new_day));
    v_to := greatest(
      coalesce(v_new_day, v_old_day),
      coalesce(v_old_day, v_new_day),
      v_today
    );
  else
  -- INSERT
    if coalesce(new.deduct_cash, false) = false or coalesce(new.scope, 'branch') <> 'branch' then
      return new;
    end if;
    v_from := least(v_new_day, v_today);
    v_to := greatest(v_new_day, v_today);
  end if;

  if v_from is null or v_to is null then
    return coalesce(new, old);
  end if;

  perform public.refresh_cash_till_days(v_branch, v_from, v_to);
  return coalesce(new, old);
end;
$$;

create or replace function public.refresh_cash_on_hand_after_expense(
  p_branch_id uuid,
  p_expense_day date,
  p_prior_expense_day date default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_branch uuid;
  v_from date;
  v_to date;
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
  v_from := least(p_expense_day, coalesce(p_prior_expense_day, p_expense_day));
  v_to := greatest(p_expense_day, coalesce(p_prior_expense_day, p_expense_day), v_today);
  perform public.refresh_cash_till_days(v_branch, v_from, v_to);
end;
$$;