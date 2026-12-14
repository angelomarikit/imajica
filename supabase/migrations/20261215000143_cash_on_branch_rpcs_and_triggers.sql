-- Cash on Branch: RPCs + refresh triggers

create or replace function public.branch_cash_on_branch_state(
  p_branch_id uuid,
  p_day date default (timezone('Asia/Manila', now()))::date
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_branch uuid;
  v_epoch date;
  v_start date;
  v_prior date;
  v_row public.branch_cash_register_days%rowtype;
  v_prior_row public.branch_cash_register_days%rowtype;
  v_beginning numeric := 0;
begin
  if p_branch_id is null or p_day is null then
    return jsonb_build_object('ok', false, 'error', 'missing branch or date');
  end if;
  if not public.can_read_clinic_branch(p_branch_id) then
    return jsonb_build_object('ok', false, 'error', 'not allowed');
  end if;

  v_branch := public.cash_on_hand_branch_id(p_branch_id);
  v_epoch := public.cash_on_hand_epoch_date(v_branch);
  v_start := coalesce(v_epoch, p_day - 90);
  v_prior := p_day - 1;

  perform public.refresh_branch_cash_register_days(v_branch, v_start, p_day);

  select * into v_prior_row
  from public.branch_cash_register_days t
  where t.branch_id = v_branch and t.business_date = v_prior;

  if found then
    v_beginning := v_prior_row.computed_ending;
  else
    v_beginning := 0;
  end if;

  select * into v_row
  from public.branch_cash_register_days t
  where t.branch_id = v_branch and t.business_date = p_day;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'register refresh failed');
  end if;

  return jsonb_build_object(
    'ok', true,
    'branch_id', v_branch,
    'requested_branch_id', p_branch_id,
    'business_day', p_day,
    'prior_business_day', v_prior,
    'epoch_date', v_epoch,
    'beginning', round(v_beginning, 2),
    'cash_in', v_row.cash_in,
    'doctor_fees_out', v_row.doctor_fees_out,
    'expense_cash_out', v_row.expense_cash_out,
    'manual_deductions', v_row.manual_deductions,
    'ending', v_row.computed_ending,
    'prior_day_ending', round(coalesce(v_prior_row.computed_ending, 0), 2)
  );
end;
$$;

grant execute on function public.branch_cash_on_branch_state(uuid, date) to authenticated;

create or replace function public.branch_cash_on_branch_ledger(
  p_branch_id uuid,
  p_to_day date default (timezone('Asia/Manila', now()))::date
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_branch uuid;
  v_epoch date;
  v_start date;
  v_rows jsonb;
begin
  if p_branch_id is null or p_to_day is null then
    return jsonb_build_object('ok', false, 'error', 'missing branch or date');
  end if;
  if not public.can_read_clinic_branch(p_branch_id) then
    return jsonb_build_object('ok', false, 'error', 'not allowed');
  end if;

  v_branch := public.cash_on_hand_branch_id(p_branch_id);
  v_epoch := public.cash_on_hand_epoch_date(v_branch);
  v_start := coalesce(v_epoch, p_to_day - 90);

  perform public.refresh_branch_cash_register_days(v_branch, v_start, p_to_day);

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'date', t.business_date,
      'cash_in', t.cash_in,
      'doctor_fees_out', t.doctor_fees_out,
      'expense_cash_out', t.expense_cash_out,
      'manual_deductions', t.manual_deductions,
      'ending', t.computed_ending
    )
    order by t.business_date desc
  ), '[]'::jsonb)
  into v_rows
  from public.branch_cash_register_days t
  where t.branch_id = v_branch
    and t.business_date >= v_start
    and t.business_date <= p_to_day;

  return jsonb_build_object(
    'ok', true,
    'branch_id', v_branch,
    'epoch_date', v_epoch,
    'from_day', v_start,
    'to_day', p_to_day,
    'rows', v_rows
  );
end;
$$;

grant execute on function public.branch_cash_on_branch_ledger(uuid, date) to authenticated;

create or replace function public.branch_cash_on_branch_transactions(
  p_branch_id uuid,
  p_day date default (timezone('Asia/Manila', now()))::date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_branch uuid;
  v_from timestamptz;
  v_to timestamptz;
  v_rows jsonb;
begin
  if p_branch_id is null or p_day is null then
    return jsonb_build_object('ok', false, 'error', 'missing branch or date');
  end if;
  if not public.can_read_clinic_branch(p_branch_id) then
    return jsonb_build_object('ok', false, 'error', 'not allowed');
  end if;

  v_branch := public.cash_on_hand_branch_id(p_branch_id);
  select b.from_ts, b.to_ts into v_from, v_to
  from public.manila_calendar_day_bounds(p_day) b;

  select coalesce(jsonb_agg(row_data order by paid_at desc), '[]'::jsonb)
  into v_rows
  from (
    select jsonb_build_object(
      'payment_id', p.id,
      'sale_id', s.id,
      'paid_at', coalesce(p.payment_date, p.created_at),
      'cash_amount', p.payment_amount,
      'payment_method', 'cash',
      'staff_name', coalesce(s.staff_name, st.full_name, '—'),
      'services', coalesce((
        select string_agg(si.name, ', ' order by si.name)
        from public.sale_items si
        where si.sale_id = s.id
      ), '—'),
      'doctor_fee_amount', case
        when coalesce(s.is_doctors_procedure, false) then
          coalesce(
            nullif(s.doctor_fee_amount, 0),
            case
              when s.clinic_net_amount is not null then
                greatest(s.total_amount - s.clinic_net_amount, 0)
              else round(s.total_amount * 0.2, 2)
            end
          )
        else 0
      end,
      'is_doctors_procedure', coalesce(s.is_doctors_procedure, false)
    ) as row_data,
    coalesce(p.payment_date, p.created_at) as paid_at
    from public.payments p
    inner join public.sales s on s.id = p.sale_id
    left join public.staff st on st.id = s.staff_id
    where public.cash_on_hand_branch_id(s.branch_id) = v_branch
      and coalesce(s.lead_source, '') <> 'Migration'
      and lower(replace(replace(trim(coalesce(p.payment_method, '')), ' ', '_'), '-', '_')) = 'cash'
      and lower(coalesce(p.payment_status, '')) not in ('failed', 'cancelled', 'refunded')
      and coalesce(p.payment_date, p.created_at) >= v_from
      and coalesce(p.payment_date, p.created_at) < v_to
  ) sub;

  return jsonb_build_object(
    'ok', true,
    'branch_id', v_branch,
    'business_day', p_day,
    'rows', v_rows
  );
end;
$$;

grant execute on function public.branch_cash_on_branch_transactions(uuid, date) to authenticated;

-- Triggers: refresh register on source changes

create or replace function public.refresh_branch_cash_register_after_payment()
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
  select s.branch_id into v_branch from public.sales s where s.id = coalesce(new.sale_id, old.sale_id);
  if v_branch is null then
    return coalesce(new, old);
  end if;
  v_branch := public.cash_on_hand_branch_id(v_branch);
  v_day := (timezone('Asia/Manila', coalesce(new.payment_date, new.created_at, old.payment_date, old.created_at)))::date;
  v_today := (timezone('Asia/Manila', now()))::date;
  perform public.refresh_branch_cash_register_days(v_branch, v_day, greatest(v_day, v_today));
  return coalesce(new, old);
end;
$$;

drop trigger if exists payments_refresh_branch_cash_register on public.payments;
create trigger payments_refresh_branch_cash_register
  after insert or update or delete on public.payments
  for each row execute function public.refresh_branch_cash_register_after_payment();

create or replace function public.refresh_branch_cash_register_after_sale()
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
  if v_branch is null then
    return coalesce(new, old);
  end if;
  if coalesce(new.is_doctors_procedure, old.is_doctors_procedure, false) = false
     and tg_op = 'UPDATE'
     and coalesce(new.doctor_fee_amount, 0) = coalesce(old.doctor_fee_amount, 0) then
    return coalesce(new, old);
  end if;
  v_day := (timezone('Asia/Manila', coalesce(new.created_at, old.created_at)))::date;
  v_today := (timezone('Asia/Manila', now()))::date;
  perform public.refresh_branch_cash_register_days(v_branch, v_day, greatest(v_day, v_today));
  return coalesce(new, old);
end;
$$;

drop trigger if exists sales_refresh_branch_cash_register on public.sales;
create trigger sales_refresh_branch_cash_register
  after insert or update of is_doctors_procedure, doctor_fee_amount, clinic_net_amount, branch_id, created_at
  on public.sales
  for each row execute function public.refresh_branch_cash_register_after_sale();

create or replace function public.refresh_branch_cash_register_after_expense()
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
  if tg_op <> 'DELETE' then
    if coalesce(new.deduct_cash, false) = false or coalesce(new.scope, 'branch') <> 'branch' then
      return new;
    end if;
  elsif coalesce(old.deduct_cash, false) = false or coalesce(old.scope, 'branch') <> 'branch' then
    return old;
  end if;
  v_today := (timezone('Asia/Manila', now()))::date;
  perform public.refresh_branch_cash_register_days(v_branch, v_day, greatest(v_day, v_today));
  return coalesce(new, old);
end;
$$;

drop trigger if exists operational_expenses_refresh_branch_cash_register on public.operational_expenses;
create trigger operational_expenses_refresh_branch_cash_register
  after insert or update or delete on public.operational_expenses
  for each row execute function public.refresh_branch_cash_register_after_expense();

create or replace function public.refresh_branch_cash_register_after_deduction()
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
  v_day := coalesce(new.business_date, old.business_date);
  if v_branch is null or v_day is null then
    return coalesce(new, old);
  end if;
  v_today := (timezone('Asia/Manila', now()))::date;
  perform public.refresh_branch_cash_register_days(v_branch, v_day, greatest(v_day, v_today));
  return coalesce(new, old);
end;
$$;

drop trigger if exists branch_cash_deductions_refresh_register on public.branch_cash_deductions;
create trigger branch_cash_deductions_refresh_register
  after insert or update or delete on public.branch_cash_deductions
  for each row execute function public.refresh_branch_cash_register_after_deduction();