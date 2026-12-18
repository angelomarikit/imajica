-- Cash on Branch was missing legacy bank/remittance rows in cash_drawer_days.manual_deducted.
-- Automated till (cash_till_days) subtracts those; the register only read branch_cash_deductions → inflated ending.
-- Also align doctor fee deduction with till (capped at cash paid on the sale, canonical branch scope).

create or replace function public.branch_cash_on_branch_manual_day(
  p_branch_id uuid,
  p_day date
)
returns numeric
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_branch uuid;
  v_scope text;
  v_new numeric := 0;
  v_legacy numeric := 0;
begin
  if p_branch_id is null or p_day is null then
    return 0;
  end if;

  v_branch := public.cash_on_hand_branch_id(p_branch_id);
  v_scope := public.cash_drawer_scope(v_branch);

  select coalesce(sum(d.amount), 0)
  into v_new
  from public.branch_cash_deductions d
  where public.cash_on_hand_branch_id(d.branch_id) = v_branch
    and d.business_date = p_day;

  select coalesce(c.manual_deducted, 0)
  into v_legacy
  from public.cash_drawer_days c
  where c.scope = v_scope
    and c.date_key = p_day;

  return coalesce(v_new, 0) + coalesce(v_legacy, 0);
end;
$$;

comment on function public.branch_cash_on_branch_manual_day(uuid, date) is
  'Manual cash out for calendar day: branch_cash_deductions plus legacy cash_drawer_days.manual_deducted (remittance/bank).';

create or replace function public.branch_cash_on_branch_doctor_fees(
  p_branch_id uuid,
  p_from timestamptz,
  p_to timestamptz
)
returns numeric
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_branch uuid;
begin
  if p_branch_id is null or p_from is null or p_to is null then
    return 0;
  end if;
  if not public.can_read_clinic_branch(p_branch_id) then
    return 0;
  end if;
  v_branch := public.cash_on_hand_branch_id(p_branch_id);
  return public.branch_doctor_fees_cash_day(v_branch, p_from, p_to);
end;
$$;

comment on function public.branch_cash_on_branch_doctor_fees(uuid, timestamptz, timestamptz) is
  'Doctor cash fee hits drawer only up to physical cash collected on that sale (same rule as automated till).';

-- Till doctor fee helper: count alias clinic UUIDs on sales.
create or replace function public.branch_doctor_fees_cash_day(
  p_branch_id uuid,
  p_from timestamptz,
  p_to timestamptz
)
returns numeric
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_branch uuid;
  v_ok boolean;
  v_total numeric := 0;
begin
  if p_branch_id is null or p_from is null or p_to is null then
    return 0;
  end if;

  v_ok := public.can_read_clinic_branch(p_branch_id);
  if not v_ok then
    return 0;
  end if;

  v_branch := public.cash_on_hand_branch_id(p_branch_id);

  select coalesce(sum(
    least(
      case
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
      coalesce((
        select sum(p.payment_amount)
        from public.payments p
        where p.sale_id = s.id
          and lower(replace(replace(trim(coalesce(p.payment_method, '')), ' ', '_'), '-', '_')) = 'cash'
          and lower(coalesce(p.payment_status, '')) not in ('failed', 'cancelled', 'refunded')
      ), 0)
    )
  ), 0)
  into v_total
  from public.sales s
  where public.cash_on_hand_branch_id(s.branch_id) = v_branch
    and coalesce(s.lead_source, '') <> 'Migration'
    and s.created_at >= p_from
    and s.created_at < p_to;

  return coalesce(v_total, 0);
end;
$$;

create or replace function public.branch_cash_collected(
  p_branch_id uuid,
  p_from timestamptz,
  p_to timestamptz
)
returns numeric
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_branch uuid;
  v_ok boolean;
  v_total numeric := 0;
begin
  if p_branch_id is null or p_from is null or p_to is null then
    return 0;
  end if;

  v_ok := public.can_read_clinic_branch(p_branch_id);
  if not v_ok then
    return 0;
  end if;

  v_branch := public.cash_on_hand_branch_id(p_branch_id);

  select coalesce(sum(p.payment_amount), 0)
  into v_total
  from public.payments p
  inner join public.sales s on s.id = p.sale_id
  where public.cash_on_hand_branch_id(s.branch_id) = v_branch
    and coalesce(s.lead_source, '') <> 'Migration'
    and s.created_at >= p_from
    and s.created_at < p_to
    and lower(replace(replace(trim(coalesce(p.payment_method, '')), ' ', '_'), '-', '_')) = 'cash'
    and lower(coalesce(p.payment_status, '')) not in ('failed', 'cancelled', 'refunded');

  return coalesce(v_total, 0);
end;
$$;

comment on function public.branch_cash_collected(uuid, timestamptz, timestamptz) is
  'Automated till cash in: cash payment_amount for sales in [p_from, p_to), canonical clinic scope.';

-- Refresh register when legacy manual deduct / official close row changes.
create or replace function public.refresh_branch_cash_register_after_drawer_day()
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
  v_branch := public.cash_on_hand_branch_id(coalesce(new.scope, old.scope)::uuid);
  v_day := coalesce(new.date_key, old.date_key);
  if v_branch is null or v_day is null then
    return coalesce(new, old);
  end if;
  v_today := (timezone('Asia/Manila', now()))::date;
  perform public.refresh_branch_cash_register_days(v_branch, v_day, greatest(v_day, v_today));
  return coalesce(new, old);
end;
$$;

drop trigger if exists cash_drawer_days_refresh_branch_cash_register on public.cash_drawer_days;
create trigger cash_drawer_days_refresh_branch_cash_register
  after insert or update or delete on public.cash_drawer_days
  for each row execute function public.refresh_branch_cash_register_after_drawer_day();

-- HQ / clinic reconcile: legacy deducts vs register (diagnose Lipa-style drift).
create or replace function public.branch_cash_on_branch_reconcile(
  p_branch_id uuid,
  p_to_day date default (timezone('Asia/Manila', now()))::date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_branch uuid;
  v_scope text;
  v_epoch date;
  v_row public.branch_cash_register_days%rowtype;
  v_legacy_deduct_total numeric := 0;
  v_register_manual_total numeric := 0;
  v_new_deduct_total numeric := 0;
begin
  if p_branch_id is null or p_to_day is null then
    return jsonb_build_object('ok', false, 'error', 'missing branch or date');
  end if;
  if not public.can_read_clinic_branch(p_branch_id) then
    return jsonb_build_object('ok', false, 'error', 'not allowed');
  end if;

  v_branch := public.cash_on_hand_branch_id(p_branch_id);
  v_scope := public.cash_drawer_scope(v_branch);
  v_epoch := public.cash_on_hand_epoch_date(v_branch);

  perform public.refresh_branch_cash_register_days(v_branch, coalesce(v_epoch, p_to_day - 90), p_to_day);

  select * into v_row
  from public.branch_cash_register_days t
  where t.branch_id = v_branch and t.business_date = p_to_day;

  select coalesce(sum(c.manual_deducted), 0)
  into v_legacy_deduct_total
  from public.cash_drawer_days c
  where c.scope = v_scope
    and c.date_key >= coalesce(v_epoch, p_to_day - 90)
    and c.date_key <= p_to_day;

  select coalesce(sum(t.manual_deductions), 0)
  into v_register_manual_total
  from public.branch_cash_register_days t
  where t.branch_id = v_branch
    and t.business_date >= coalesce(v_epoch, p_to_day - 90)
    and t.business_date <= p_to_day;

  select coalesce(sum(d.amount), 0)
  into v_new_deduct_total
  from public.branch_cash_deductions d
  where public.cash_on_hand_branch_id(d.branch_id) = v_branch
    and d.business_date >= coalesce(v_epoch, p_to_day - 90)
    and d.business_date <= p_to_day;

  return jsonb_build_object(
    'ok', true,
    'branch_id', v_branch,
    'epoch_date', v_epoch,
    'to_day', p_to_day,
    'ending', coalesce(v_row.computed_ending, 0),
    'legacy_manual_deducted_sum', v_legacy_deduct_total,
    'branch_cash_deductions_sum', v_new_deduct_total,
    'register_manual_deductions_sum', v_register_manual_total,
    'note', 'If legacy_manual_deducted_sum was omitted before migration 20261223000052, ending was too high by roughly that gap.'
  );
end;
$$;

grant execute on function public.branch_cash_on_branch_reconcile(uuid, date) to authenticated;

-- Rebuild all clinic registers from epoch through today (apply after SQL editor run).
do $$
declare
  r record;
  v_today date := (timezone('Asia/Manila', now()))::date;
begin
  for r in
    select e.branch_id, e.epoch_date
    from public.branch_cash_on_hand_epochs e
  loop
    perform public.refresh_branch_cash_register_days(r.branch_id, r.epoch_date, v_today);
  end loop;
end;
$$;