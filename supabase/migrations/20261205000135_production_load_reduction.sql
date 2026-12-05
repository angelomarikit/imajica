-- Multi-tab clinic load: fewer per-row RLS checks, serialize till refresh, refresh today only when chain exists.

create or replace function public.refresh_cash_till_days(
  p_branch_id uuid,
  p_from_day date,
  p_to_day date
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cash_branch uuid;
  v_scope text;
  v_epoch date;
  v_start_day date;
  v_last_date date;
  v_loop_from date;
  v_d date;
  v_from timestamptz;
  v_to timestamptz;
  v_balance numeric := 0;
  v_prev_ending numeric := 0;
  v_cash_in numeric;
  v_doctor numeric;
  v_expense numeric;
  v_manual numeric;
  v_day_end numeric;
  v_lock_key bigint;
begin
  if p_branch_id is null or p_from_day is null or p_to_day is null then
    return;
  end if;
  if p_from_day > p_to_day then
    return;
  end if;

  v_cash_branch := public.cash_on_hand_branch_id(p_branch_id);
  v_lock_key := hashtext(v_cash_branch::text);
  if not pg_try_advisory_xact_lock(v_lock_key) then
    return;
  end if;

  v_scope := public.cash_drawer_scope(p_branch_id);
  v_epoch := public.cash_on_hand_epoch_date(v_cash_branch);
  v_start_day := greatest(p_from_day, coalesce(v_epoch, p_from_day));

  if v_start_day > p_to_day then
    return;
  end if;

  select max(t.business_date)
  into v_last_date
  from public.cash_till_days t
  where t.branch_id = v_cash_branch;

  if v_last_date is null or v_last_date < v_start_day then
    v_loop_from := v_start_day;
    select t.computed_ending
    into v_prev_ending
    from public.cash_till_days t
    where t.branch_id = v_cash_branch
      and t.business_date = v_start_day - 1;
    v_balance := coalesce(v_prev_ending, 0);
  elsif v_last_date >= p_to_day then
    v_loop_from := p_to_day;
    select t.computed_ending
    into v_balance
    from public.cash_till_days t
    where t.branch_id = v_cash_branch
      and t.business_date = p_to_day - 1;
    v_balance := coalesce(v_balance, 0);
  else
    v_loop_from := v_last_date + 1;
    select t.computed_ending
    into v_balance
    from public.cash_till_days t
    where t.branch_id = v_cash_branch
      and t.business_date = v_last_date;
    v_balance := coalesce(v_balance, 0);
  end if;

  if v_loop_from > p_to_day then
    return;
  end if;

  v_d := v_loop_from;
  while v_d <= p_to_day loop
    if v_d > v_loop_from then
      select t.computed_ending
      into v_balance
      from public.cash_till_days t
      where t.branch_id = v_cash_branch
        and t.business_date = v_d - 1;
      v_balance := coalesce(v_balance, 0);
    elsif v_d = v_loop_from and v_d > v_start_day then
      select t.computed_ending
      into v_prev_ending
      from public.cash_till_days t
      where t.branch_id = v_cash_branch
        and t.business_date = v_d - 1;
      v_balance := coalesce(v_prev_ending, v_balance);
    end if;

    select b.from_ts, b.to_ts into v_from, v_to
    from public.cash_business_day_bounds(v_d) b;

    v_cash_in := public.branch_cash_collected(v_cash_branch, v_from, v_to);
    v_expense := public.branch_expense_cash_day(v_cash_branch, v_d);
    v_doctor := public.branch_doctor_fees_cash_day(v_cash_branch, v_from, v_to);

    select coalesce(c.manual_deducted, 0)
    into v_manual
    from public.cash_drawer_days c
    where c.scope = v_scope
      and c.date_key = v_d;

    if not found then
      v_manual := 0;
    end if;

    v_day_end := greatest(
      round(
        v_balance + coalesce(v_cash_in, 0) - coalesce(v_expense, 0)
          - coalesce(v_doctor, 0) - coalesce(v_manual, 0),
        2
      ),
      0
    );

    insert into public.cash_till_days (
      branch_id,
      business_date,
      cash_in,
      doctor_cash_out,
      expense_cash_out,
      manual_cash_out,
      computed_ending,
      refreshed_at
    )
    values (
      v_cash_branch,
      v_d,
      round(coalesce(v_cash_in, 0), 2),
      round(coalesce(v_doctor, 0), 2),
      round(coalesce(v_expense, 0), 2),
      round(coalesce(v_manual, 0), 2),
      v_day_end,
      now()
    )
    on conflict (branch_id, business_date) do update
    set
      cash_in = excluded.cash_in,
      doctor_cash_out = excluded.doctor_cash_out,
      expense_cash_out = excluded.expense_cash_out,
      manual_cash_out = excluded.manual_cash_out,
      computed_ending = excluded.computed_ending,
      refreshed_at = now();

    v_balance := v_day_end;
    v_d := v_d + 1;
  end loop;
end;
$$;

create or replace function public.branch_cash_on_hand_state(
  p_branch_id uuid,
  p_cash_day date
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_cash_branch uuid;
  v_scope text;
  v_prior_day date;
  v_epoch date;
  v_start_day date;
  v_beginning numeric := 0;
  v_prior_row public.cash_till_days%rowtype;
  v_today_row public.cash_till_days%rowtype;
  v_unclosed int := 0;
  v_skip_refresh boolean := false;
  v_has_prior boolean := false;
begin
  if p_branch_id is null or p_cash_day is null then
    return jsonb_build_object('ok', false, 'error', 'missing branch or date');
  end if;

  if not public.can_read_clinic_branch(p_branch_id) then
    return jsonb_build_object('ok', false, 'error', 'not allowed');
  end if;

  v_cash_branch := public.cash_on_hand_branch_id(p_branch_id);
  v_scope := public.cash_drawer_scope(p_branch_id);
  v_prior_day := p_cash_day - 1;
  v_epoch := public.cash_on_hand_epoch_date(v_cash_branch);
  v_start_day := coalesce(v_epoch, p_cash_day - 90);

  select *
  into v_today_row
  from public.cash_till_days t
  where t.branch_id = v_cash_branch
    and t.business_date = p_cash_day;

  if found and v_today_row.refreshed_at > now() - interval '5 minutes' then
    v_skip_refresh := true;
  end if;

  select exists (
    select 1
    from public.cash_till_days t
    where t.branch_id = v_cash_branch
      and t.business_date = v_prior_day
  )
  into v_has_prior;

  if not v_skip_refresh then
    if v_has_prior then
      perform public.refresh_cash_till_days(v_cash_branch, p_cash_day, p_cash_day);
    else
      perform public.refresh_cash_till_days(v_cash_branch, v_start_day, p_cash_day);
    end if;
  end if;

  select *
  into v_prior_row
  from public.cash_till_days t
  where t.branch_id = v_cash_branch
    and t.business_date = v_prior_day;

  if found then
    v_beginning := v_prior_row.computed_ending;
  else
    v_beginning := 0;
  end if;

  select *
  into v_today_row
  from public.cash_till_days t
  where t.branch_id = v_cash_branch
    and t.business_date = p_cash_day;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'till refresh failed');
  end if;

  select count(*)
  into v_unclosed
  from public.cash_till_days t
  where t.branch_id = v_cash_branch
    and t.business_date >= v_start_day
    and t.business_date <= v_prior_day
    and t.cash_in > 0
    and t.manual_cash_out = 0;

  return jsonb_build_object(
    'ok', true,
    'branch_id', v_cash_branch,
    'requested_branch_id', p_branch_id,
    'cash_day', p_cash_day,
    'prior_cash_day', v_prior_day,
    'cash_on_hand_epoch', v_epoch,
    'beginning', round(v_beginning, 2),
    'beginning_source', 'automated_till',
    'last_confirmed_date', null,
    'unclosed_days', v_unclosed,
    'carried_balance', round(v_beginning, 2),
    'prior_day_ending', round(coalesce(v_prior_row.computed_ending, 0), 2),
    'prior_day_confirmed_ending', null,
    'prior_day_computed_ending', round(coalesce(v_prior_row.computed_ending, 0), 2),
    'carry_reconcile_gap', 0,
    'cash_in', v_today_row.cash_in,
    'expense_cash_out', v_today_row.expense_cash_out,
    'doctor_fees_cash_day', v_today_row.doctor_cash_out,
    'manual_deducted', v_today_row.manual_cash_out,
    'ending', v_today_row.computed_ending,
    'prior_day_computed_cash', coalesce(v_prior_row.cash_in, 0),
    'prior_day_doctor_fees', coalesce(v_prior_row.doctor_cash_out, 0),
    'prior_day_expense_cash_out', coalesce(v_prior_row.expense_cash_out, 0)
  );
end;
$$;

create or replace function public.fetch_clinic_appointments(
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_rows jsonb;
  v_from timestamptz;
  v_to timestamptz;
  v_manila_now timestamptz;
  v_allowed uuid[];
begin
  if auth.uid() is null then
    return '[]'::jsonb;
  end if;

  v_manila_now := timezone('Asia/Manila', now());
  v_from := coalesce(p_from, date_trunc('month', v_manila_now) - interval '1 month');
  v_to := coalesce(p_to, date_trunc('month', v_manila_now) + interval '2 months');

  if v_from >= v_to then
    return '[]'::jsonb;
  end if;

  select coalesce(array_agg(b.id), '{}')
  into v_allowed
  from public.branches b
  where public.can_read_clinic_branch(b.id);

  if coalesce(array_length(v_allowed, 1), 0) = 0 then
    return '[]'::jsonb;
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', a.id,
        'client_id', a.client_id,
        'branch_id', a.branch_id,
        'treatment_id', a.treatment_id,
        'staff_id', a.staff_id,
        'room_id', a.room_id,
        'start_at', a.start_at,
        'end_at', a.end_at,
        'duration_minutes', a.duration_minutes,
        'status', a.status,
        'notes', a.notes,
        'price', a.price,
        'booking_date', a.booking_date,
        'treatment_name', a.treatment_name,
        'treatment_name_2', a.treatment_name_2,
        'campaign_promo', a.campaign_promo,
        'promo_code', a.promo_code,
        'client_status', a.client_status,
        'clinic', a.clinic,
        'down_payment', a.down_payment,
        'staff_name', a.staff_name,
        'lead_source', a.lead_source,
        'client_phone', a.client_phone,
        'client_email', a.client_email,
        'client_full_name', c.full_name,
        'branch_name', b.name,
        'treatment_catalog_name', t.name,
        'staff_full_name', s.full_name
      )
      order by a.start_at asc
    ),
    '[]'::jsonb
  )
  into v_rows
  from public.appointments a
  left join public.clients c on c.id = a.client_id
  left join public.branches b on b.id = a.branch_id
  left join public.treatments t on t.id = a.treatment_id
  left join public.staff s on s.id = a.staff_id
  where a.start_at >= v_from
    and a.start_at < v_to
    and a.branch_id = any (v_allowed);

  return v_rows;
end;
$$;