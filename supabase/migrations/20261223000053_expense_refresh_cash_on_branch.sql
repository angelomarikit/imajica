-- Canonical clinic drawer: Cash on Branch register (not legacy cash_till_days).
-- Expense saves + client refresh_cash_on_hand_after_expense now rebuild branch_cash_register_days only.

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
  v_start date;
begin
  if p_branch_id is null or p_expense_day is null then
    return;
  end if;
  if not public.can_read_clinic_branch(p_branch_id) then
    return;
  end if;
  v_branch := public.cash_on_hand_branch_id(p_branch_id);
  v_today := (timezone('Asia/Manila', now()))::date;
  v_start := greatest(
    coalesce(public.cash_on_hand_epoch_date(v_branch), p_expense_day),
    p_expense_day
  );
  perform public.refresh_branch_cash_register_days(v_branch, v_start, greatest(v_expense_day, v_today));
end;
$$;

comment on function public.refresh_cash_on_hand_after_expense(uuid, date) is
  'After expense save: refresh Cash on Branch register (branch_cash_register_days). Legacy name kept for app RPC.';