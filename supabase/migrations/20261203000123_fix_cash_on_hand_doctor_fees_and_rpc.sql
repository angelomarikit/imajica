-- Permanent, set-based Cash on Hand engine + day-by-day audit ledger RPC.
-- Fixes:
-- 1. Ensures public.branch_doctor_fees_cash_day exists (live DB was missing
--    20261115000113, causing branch_cash_on_hand_state to return HTTP 404 and
--    triggering a client-side fallback that dropped remittances older than 14 days).
-- 2. Deducts doctor procedure fees from physical Cash on Hand ONLY up to the
--    physical cash collected on that sale (Credit Card / QR PH / GCash doctor
--    procedures never wrongly subtract from physical cash in the drawer).
-- 3. Replaces the slow per-day loop in branch_cash_on_hand_state with fast,
--    set-based SQL over the entire epoch timeline (zero 14-day/90-day drift).
-- 4. Adds branch_cash_on_hand_ledger(branch_id, to_day) so Clinic Managers and
--    HQ can inspect the exact day-by-day running till balance directly in the app.

-- Ensure all 4 company-owned clinics have the rollout epoch (2026-11-13).
insert into public.branch_cash_on_hand_epochs (branch_id, epoch_date)
select b.id, '2026-11-13'::date
from public.branches b
where b.id in (
  '22222222-2222-2222-2222-222222222201'::uuid, -- San Mateo
  '22222222-2222-2222-2222-222222222202'::uuid, -- Cainta
  '22222222-2222-2222-2222-222222222203'::uuid, -- Pasig
  '22222222-2222-2222-2222-222222222204'::uuid  -- Lipa
)
on conflict (branch_id) do nothing;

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

  select coalesce(sum(
    least(
      case
        when coalesce(s.is_doctors_procedure, false) then
          coalesce(
            s.doctor_fee_amount,
            case
              when s.clinic_net_amount is not null
                then greatest(s.total_amount - s.clinic_net_amount, 0)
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
  where s.branch_id = p_branch_id
    and coalesce(s.lead_source, '') <> 'Migration'
    and s.created_at >= p_from
    and s.created_at < p_to;

  return coalesce(v_total, 0);
end;
$$;

comment on function public.branch_doctor_fees_cash_day(uuid, timestamptz, timestamptz) is
  'Cash on Hand till deduction: doctor_fee_amount on doctor''s-procedure sales in [p_from, p_to), capped at physical cash paid on that sale.';

grant execute on function public.branch_doctor_fees_cash_day(uuid, timestamptz, timestamptz)
  to authenticated;

create or replace function public.branch_cash_on_hand_state(
  p_branch_id uuid,
  p_cash_day date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_ok boolean;
  v_scope text;
  v_prior_day date;
  v_epoch date;
  v_start_day date;
  v_start_ts timestamptz;
  v_prior_end_ts timestamptz;
  v_today_start_ts timestamptz;
  v_today_end_ts timestamptz;
  v_prior_start_ts timestamptz;
  v_carry_cash numeric := 0;
  v_carry_expense numeric := 0;
  v_carry_doctor numeric := 0;
  v_carry_manual numeric := 0;
  v_beginning numeric := 0;
  v_today_cash numeric := 0;
  v_today_expense numeric := 0;
  v_today_doctor numeric := 0;
  v_today_manual numeric := 0;
  v_ending numeric := 0;
  v_prior_day_cash numeric := 0;
  v_prior_day_doctor numeric := 0;
  v_prior_day_expense numeric := 0;
  v_unclosed int := 0;
begin
  if p_branch_id is null or p_cash_day is null then
    return jsonb_build_object('ok', false, 'error', 'missing branch or date');
  end if;

  v_ok := public.can_read_clinic_branch(p_branch_id);
  if not v_ok then
    return jsonb_build_object('ok', false, 'error', 'not allowed');
  end if;

  v_scope := p_branch_id::text;
  v_prior_day := p_cash_day - 1;
  v_epoch := public.cash_on_hand_epoch_date(p_branch_id);

  if v_epoch is not null then
    v_start_day := v_epoch;
  else
    v_start_day := p_cash_day - 90;
  end if;

  -- Carryover period: [v_start_day 08:00+08, p_cash_day 08:00+08)
  if v_start_day <= v_prior_day then
    v_start_ts := (v_start_day::text || 'T08:00:00+08:00')::timestamptz;
    v_prior_end_ts := (p_cash_day::text || 'T08:00:00+08:00')::timestamptz;
    v_prior_start_ts := (v_prior_day::text || 'T08:00:00+08:00')::timestamptz;

    -- 1. Total physical cash collected in carryover window + prior day cash
    select
      coalesce(sum(p.payment_amount), 0),
      coalesce(sum(p.payment_amount) filter (
        where s.created_at >= v_prior_start_ts and s.created_at < v_prior_end_ts
      ), 0)
    into v_carry_cash, v_prior_day_cash
    from public.payments p
    inner join public.sales s on s.id = p.sale_id
    where s.branch_id = p_branch_id
      and coalesce(s.lead_source, '') <> 'Migration'
      and s.created_at >= v_start_ts
      and s.created_at < v_prior_end_ts
      and lower(replace(replace(trim(coalesce(p.payment_method, '')), ' ', '_'), '-', '_')) = 'cash'
      and lower(coalesce(p.payment_status, '')) not in ('failed', 'cancelled', 'refunded');

    -- 2. Total cash-paid doctor fees in carryover window + prior day
    select
      coalesce(sum(df.doc_cash), 0),
      coalesce(sum(df.doc_cash) filter (
        where df.created_at >= v_prior_start_ts and df.created_at < v_prior_end_ts
      ), 0)
    into v_carry_doctor, v_prior_day_doctor
    from (
      select
        s.created_at,
        least(
          coalesce(
            s.doctor_fee_amount,
            case
              when s.clinic_net_amount is not null
                then greatest(s.total_amount - s.clinic_net_amount, 0)
              else round(s.total_amount * 0.2, 2)
            end
          ),
          coalesce((
            select sum(p.payment_amount)
            from public.payments p
            where p.sale_id = s.id
              and lower(replace(replace(trim(coalesce(p.payment_method, '')), ' ', '_'), '-', '_')) = 'cash'
              and lower(coalesce(p.payment_status, '')) not in ('failed', 'cancelled', 'refunded')
          ), 0)
        ) as doc_cash
      from public.sales s
      where s.branch_id = p_branch_id
        and coalesce(s.lead_source, '') <> 'Migration'
        and coalesce(s.is_doctors_procedure, false) = true
        and s.created_at >= v_start_ts
        and s.created_at < v_prior_end_ts
    ) df;

    -- 3. Total deductible cash expenses in carryover window + prior day
    select
      coalesce(sum(e.amount), 0),
      coalesce(sum(e.amount) filter (where e.expense_date = v_prior_day), 0)
    into v_carry_expense, v_prior_day_expense
    from public.operational_expenses e
    where e.branch_id = p_branch_id
      and e.expense_date >= v_start_day
      and e.expense_date <= v_prior_day
      and e.status = 'active'
      and e.deduct_cash = true;

    -- 4. Total manual deductions (bank deposits / remittances) in carryover window
    select coalesce(sum(c.manual_deducted), 0)
    into v_carry_manual
    from public.cash_drawer_days c
    where c.scope = v_scope
      and c.date_key >= v_start_day
      and c.date_key <= v_prior_day;

    -- Count days with cash collected and no manual deduction
    select count(*)
    into v_unclosed
    from (
      select (timezone('Asia/Manila', s.created_at) - interval '8 hours')::date as bday
      from public.payments p
      inner join public.sales s on s.id = p.sale_id
      where s.branch_id = p_branch_id
        and coalesce(s.lead_source, '') <> 'Migration'
        and s.created_at >= v_start_ts
        and s.created_at < v_prior_end_ts
        and lower(replace(replace(trim(coalesce(p.payment_method, '')), ' ', '_'), '-', '_')) = 'cash'
        and lower(coalesce(p.payment_status, '')) not in ('failed', 'cancelled', 'refunded')
      group by 1
      having sum(p.payment_amount) > 0
    ) cd
    left join public.cash_drawer_days d
      on d.scope = v_scope and d.date_key = cd.bday
    where coalesce(d.manual_deducted, 0) = 0;
  end if;

  v_beginning := greatest(
    round(v_carry_cash - v_carry_expense - v_carry_doctor - v_carry_manual, 2),
    0
  );

  -- Today's business day: [p_cash_day 08:00+08, (p_cash_day + 1) 08:00+08)
  v_today_start_ts := (p_cash_day::text || 'T08:00:00+08:00')::timestamptz;
  v_today_end_ts := ((p_cash_day + 1)::text || 'T08:00:00+08:00')::timestamptz;

  select coalesce(sum(p.payment_amount), 0)
  into v_today_cash
  from public.payments p
  inner join public.sales s on s.id = p.sale_id
  where s.branch_id = p_branch_id
    and coalesce(s.lead_source, '') <> 'Migration'
    and s.created_at >= v_today_start_ts
    and s.created_at < v_today_end_ts
    and lower(replace(replace(trim(coalesce(p.payment_method, '')), ' ', '_'), '-', '_')) = 'cash'
    and lower(coalesce(p.payment_status, '')) not in ('failed', 'cancelled', 'refunded');

  select coalesce(sum(e.amount), 0)
  into v_today_expense
  from public.operational_expenses e
  where e.branch_id = p_branch_id
    and e.expense_date = p_cash_day
    and e.status = 'active'
    and e.deduct_cash = true;

  v_today_doctor := public.branch_doctor_fees_cash_day(
    p_branch_id,
    v_today_start_ts,
    v_today_end_ts
  );

  select coalesce(c.manual_deducted, 0)
  into v_today_manual
  from public.cash_drawer_days c
  where c.scope = v_scope
    and c.date_key = p_cash_day;

  if not found then
    v_today_manual := 0;
  end if;

  v_ending := greatest(
    round(
      v_beginning
      + coalesce(v_today_cash, 0)
      - coalesce(v_today_expense, 0)
      - coalesce(v_today_doctor, 0)
      - coalesce(v_today_manual, 0),
      2
    ),
    0
  );

  return jsonb_build_object(
    'ok', true,
    'branch_id', p_branch_id,
    'cash_day', p_cash_day,
    'prior_cash_day', v_prior_day,
    'cash_on_hand_epoch', v_epoch,
    'beginning', v_beginning,
    'beginning_source', 'computed_carry',
    'last_confirmed_date', null,
    'unclosed_days', v_unclosed,
    'carried_balance', v_beginning,
    'cash_in', round(coalesce(v_today_cash, 0), 2),
    'expense_cash_out', round(coalesce(v_today_expense, 0), 2),
    'doctor_fees_cash_day', round(coalesce(v_today_doctor, 0), 2),
    'manual_deducted', round(coalesce(v_today_manual, 0), 2),
    'ending', v_ending,
    'prior_day_computed_cash', round(coalesce(v_prior_day_cash, 0), 2),
    'prior_day_doctor_fees', round(coalesce(v_prior_day_doctor, 0), 2),
    'prior_day_expense_cash_out', round(coalesce(v_prior_day_expense, 0), 2)
  );
end;
$$;

grant execute on function public.branch_cash_on_hand_state(uuid, date) to authenticated;

-- Day-by-day Cash on Hand audit ledger (uses the exact same rules as branch_cash_on_hand_state).
create or replace function public.branch_cash_on_hand_ledger(
  p_branch_id uuid,
  p_to_day date default (timezone('Asia/Manila', now()) - interval '8 hours')::date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_ok boolean;
  v_scope text;
  v_epoch date;
  v_start_day date;
  v_start_ts timestamptz;
  v_end_ts timestamptz;
  v_rows jsonb;
begin
  if p_branch_id is null or p_to_day is null then
    return jsonb_build_object('ok', false, 'error', 'missing branch or date');
  end if;

  v_ok := public.can_read_clinic_branch(p_branch_id);
  if not v_ok then
    return jsonb_build_object('ok', false, 'error', 'not allowed');
  end if;

  v_scope := p_branch_id::text;
  v_epoch := public.cash_on_hand_epoch_date(p_branch_id);
  v_start_day := coalesce(v_epoch, p_to_day - 90);

  if v_start_day > p_to_day then
    return jsonb_build_object(
      'ok', true,
      'branch_id', p_branch_id,
      'epoch_date', v_epoch,
      'from_day', v_start_day,
      'to_day', p_to_day,
      'rows', '[]'::jsonb
    );
  end if;

  v_start_ts := (v_start_day::text || 'T08:00:00+08:00')::timestamptz;
  v_end_ts := ((p_to_day + 1)::text || 'T08:00:00+08:00')::timestamptz;

  with cash_days as (
    select
      (timezone('Asia/Manila', s.created_at) - interval '8 hours')::date as bday,
      coalesce(sum(p.payment_amount), 0) as cash_in
    from public.payments p
    inner join public.sales s on s.id = p.sale_id
    where s.branch_id = p_branch_id
      and coalesce(s.lead_source, '') <> 'Migration'
      and s.created_at >= v_start_ts
      and s.created_at < v_end_ts
      and lower(replace(replace(trim(coalesce(p.payment_method, '')), ' ', '_'), '-', '_')) = 'cash'
      and lower(coalesce(p.payment_status, '')) not in ('failed', 'cancelled', 'refunded')
    group by 1
  ),
  doc_days as (
    select
      (timezone('Asia/Manila', s.created_at) - interval '8 hours')::date as bday,
      coalesce(sum(
        least(
          coalesce(
            s.doctor_fee_amount,
            case
              when s.clinic_net_amount is not null
                then greatest(s.total_amount - s.clinic_net_amount, 0)
              else round(s.total_amount * 0.2, 2)
            end
          ),
          coalesce((
            select sum(p.payment_amount)
            from public.payments p
            where p.sale_id = s.id
              and lower(replace(replace(trim(coalesce(p.payment_method, '')), ' ', '_'), '-', '_')) = 'cash'
              and lower(coalesce(p.payment_status, '')) not in ('failed', 'cancelled', 'refunded')
          ), 0)
        )
      ), 0) as doctor_cash
    from public.sales s
    where s.branch_id = p_branch_id
      and coalesce(s.lead_source, '') <> 'Migration'
      and coalesce(s.is_doctors_procedure, false) = true
      and s.created_at >= v_start_ts
      and s.created_at < v_end_ts
    group by 1
  ),
  exp_days as (
    select
      e.expense_date as bday,
      coalesce(sum(e.amount), 0) as expense_out
    from public.operational_expenses e
    where e.branch_id = p_branch_id
      and e.expense_date >= v_start_day
      and e.expense_date <= p_to_day
      and e.status = 'active'
      and e.deduct_cash = true
    group by 1
  ),
  manual_days as (
    select
      c.date_key as bday,
      coalesce(sum(c.manual_deducted), 0) as manual_ded
    from public.cash_drawer_days c
    where c.scope = v_scope
      and c.date_key >= v_start_day
      and c.date_key <= p_to_day
    group by 1
  ),
  all_days as (
    select bday from cash_days
    union select bday from doc_days
    union select bday from exp_days
    union select bday from manual_days
  ),
  daily as (
    select
      a.bday,
      round(coalesce(c.cash_in, 0), 2) as cash_in,
      round(coalesce(e.expense_out, 0), 2) as expense_cash_out,
      round(coalesce(d.doctor_cash, 0), 2) as doctor_fees_cash_day,
      round(coalesce(m.manual_ded, 0), 2) as manual_deducted
    from all_days a
    left join cash_days c on c.bday = a.bday
    left join exp_days e on e.bday = a.bday
    left join doc_days d on d.bday = a.bday
    left join manual_days m on m.bday = a.bday
  ),
  running as (
    select
      bday,
      cash_in,
      expense_cash_out,
      doctor_fees_cash_day,
      manual_deducted,
      round(
        sum(cash_in - expense_cash_out - doctor_fees_cash_day - manual_deducted)
          over (order by bday asc rows between unbounded preceding and current row),
        2
      ) as running_ending
    from daily
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'date', r.bday,
        'cash_in', r.cash_in,
        'expense_cash_out', r.expense_cash_out,
        'doctor_fees_cash_day', r.doctor_fees_cash_day,
        'manual_deducted', r.manual_deducted,
        'running_ending', r.running_ending
      )
      order by r.bday desc
    ),
    '[]'::jsonb
  )
  into v_rows
  from running r;

  return jsonb_build_object(
    'ok', true,
    'branch_id', p_branch_id,
    'epoch_date', v_epoch,
    'from_day', v_start_day,
    'to_day', p_to_day,
    'rows', v_rows
  );
end;
$$;

grant execute on function public.branch_cash_on_hand_ledger(uuid, date) to authenticated;
