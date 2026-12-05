-- Automated Cash on Hand: materialized per business day (staff formula only).
-- Carry = prior day computed_ending. No routine physical confirm.
-- refresh_cash_till_days is the single implementation of the till loop.

create table if not exists public.cash_till_days (
  branch_id uuid not null references public.branches (id) on delete cascade,
  business_date date not null,
  cash_in numeric(14, 2) not null default 0,
  doctor_cash_out numeric(14, 2) not null default 0,
  expense_cash_out numeric(14, 2) not null default 0,
  manual_cash_out numeric(14, 2) not null default 0,
  computed_ending numeric(14, 2) not null default 0,
  refreshed_at timestamptz not null default now(),
  constraint cash_till_days_pkey primary key (branch_id, business_date)
);

create index if not exists cash_till_days_branch_date_desc_idx
  on public.cash_till_days (branch_id, business_date desc);

comment on table public.cash_till_days is
  'Automated till per 8:00 AM Manila business day. COH = prior computed_ending + cash_in - outs.';

alter table public.cash_till_days enable row level security;

drop policy if exists cash_till_days_select on public.cash_till_days;
create policy cash_till_days_select
  on public.cash_till_days
  for select
  to authenticated
  using (public.can_read_clinic_branch(branch_id));

grant select on public.cash_till_days to authenticated;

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
begin
  if p_branch_id is null or p_from_day is null or p_to_day is null then
    return;
  end if;
  if p_from_day > p_to_day then
    return;
  end if;

  v_cash_branch := public.cash_on_hand_branch_id(p_branch_id);
  v_scope := public.cash_drawer_scope(p_branch_id);
  v_epoch := public.cash_on_hand_epoch_date(v_cash_branch);
  v_start_day := greatest(p_from_day, coalesce(v_epoch, p_from_day));

  if v_start_day > p_to_day then
    return;
  end if;

  -- Opening balance = day before v_start_day ending (if any).
  select t.computed_ending
  into v_prev_ending
  from public.cash_till_days t
  where t.branch_id = v_cash_branch
    and t.business_date = v_start_day - 1;

  v_balance := coalesce(v_prev_ending, 0);

  v_d := v_start_day;
  while v_d <= p_to_day loop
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

comment on function public.refresh_cash_till_days(uuid, date, date) is
  'Rebuild automated till rows for [p_from_day, p_to_day]. Single source for COH components.';

grant execute on function public.refresh_cash_till_days(uuid, date, date) to authenticated;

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

  perform public.refresh_cash_till_days(v_cash_branch, v_start_day, p_cash_day);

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

grant execute on function public.branch_cash_on_hand_state(uuid, date) to authenticated;

create or replace function public.branch_cash_on_hand_ledger(
  p_branch_id uuid,
  p_to_day date default (timezone('Asia/Manila', now()) - interval '8 hours')::date
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_cash_branch uuid;
  v_epoch date;
  v_start_day date;
  v_rows jsonb;
begin
  if p_branch_id is null or p_to_day is null then
    return jsonb_build_object('ok', false, 'error', 'missing branch or date');
  end if;

  if not public.can_read_clinic_branch(p_branch_id) then
    return jsonb_build_object('ok', false, 'error', 'not allowed');
  end if;

  v_cash_branch := public.cash_on_hand_branch_id(p_branch_id);
  v_epoch := public.cash_on_hand_epoch_date(v_cash_branch);
  v_start_day := coalesce(v_epoch, p_to_day - 90);

  perform public.refresh_cash_till_days(v_cash_branch, v_start_day, p_to_day);

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'date', t.business_date,
        'cash_in', t.cash_in,
        'expense_cash_out', t.expense_cash_out,
        'doctor_fees_cash_day', t.doctor_cash_out,
        'manual_deducted', t.manual_cash_out,
        'computed_ending', t.computed_ending,
        'confirmed_ending', null,
        'running_ending', t.computed_ending
      )
      order by t.business_date desc
    ),
    '[]'::jsonb
  )
  into v_rows
  from public.cash_till_days t
  where t.branch_id = v_cash_branch
    and t.business_date >= v_start_day
    and t.business_date <= p_to_day;

  return jsonb_build_object(
    'ok', true,
    'branch_id', v_cash_branch,
    'epoch_date', v_epoch,
    'from_day', v_start_day,
    'to_day', p_to_day,
    'rows', v_rows
  );
end;
$$;

grant execute on function public.branch_cash_on_hand_ledger(uuid, date) to authenticated;