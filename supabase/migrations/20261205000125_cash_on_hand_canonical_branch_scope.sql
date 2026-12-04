-- Lipa / other clinics: duplicate branch UUIDs on clinic PCs split cash_drawer_days
-- from sales (canonical seed id). Normalize scope + sales queries to canonical clinic id.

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

-- Merge drawer rows saved under alias UUID scopes into canonical scope (keep higher amounts).
insert into public.cash_drawer_days (scope, branch_id, date_key, confirmed_ending, manual_deducted, updated_at)
select
  public.cash_drawer_scope(c.scope::uuid),
  public.cash_on_hand_branch_id(c.scope::uuid),
  c.date_key,
  max(c.confirmed_ending),
  max(c.manual_deducted),
  now()
from public.cash_drawer_days c
where c.scope ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  and c.scope <> 'all'
group by public.cash_drawer_scope(c.scope::uuid), public.cash_on_hand_branch_id(c.scope::uuid), c.date_key
on conflict (scope, date_key) do update
set
  confirmed_ending = greatest(public.cash_drawer_days.confirmed_ending, excluded.confirmed_ending),
  manual_deducted = greatest(public.cash_drawer_days.manual_deducted, excluded.manual_deducted),
  branch_id = excluded.branch_id,
  updated_at = now();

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
  v_cash_branch uuid;
  v_scope text;
  v_prior_day date;
  v_epoch date;
  v_start_day date;
  v_d date;
  v_from timestamptz;
  v_to timestamptz;
  v_balance numeric := 0;
  v_day_cash numeric;
  v_day_expense numeric;
  v_day_doctor numeric;
  v_day_manual numeric;
  v_day_computed numeric;
  v_day_confirmed numeric;
  v_last_confirm date;
  v_unclosed int := 0;
  v_beginning numeric := 0;
  v_beginning_source text := 'computed_carry';
  v_today_cash numeric := 0;
  v_today_expense numeric := 0;
  v_today_doctor numeric := 0;
  v_today_manual numeric := 0;
  v_ending numeric := 0;
  v_prior_day_cash numeric := 0;
  v_prior_day_doctor numeric := 0;
  v_prior_day_expense numeric := 0;
  v_prior_day_ending numeric := 0;
  v_prior_day_confirmed numeric := null;
  v_prior_day_computed_end numeric := 0;
  v_reconcile_gap numeric := 0;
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
  v_last_confirm := null;

  if v_start_day <= v_prior_day then
    v_d := v_start_day;
    while v_d <= v_prior_day loop
      select b.from_ts, b.to_ts into v_from, v_to
      from public.cash_business_day_bounds(v_d) b;

      v_day_cash := public.branch_cash_collected(v_cash_branch, v_from, v_to);
      v_day_expense := public.branch_expense_cash_day(v_cash_branch, v_d);
      v_day_doctor := public.branch_doctor_fees_cash_day(v_cash_branch, v_from, v_to);

      select coalesce(c.manual_deducted, 0), nullif(c.confirmed_ending, 0)
      into v_day_manual, v_day_confirmed
      from public.cash_drawer_days c
      where c.scope = v_scope
        and c.date_key = v_d;

      if not found then
        v_day_manual := 0;
        v_day_confirmed := null;
      end if;

      v_day_computed := round(
        v_balance + coalesce(v_day_cash, 0) - coalesce(v_day_expense, 0)
          - coalesce(v_day_doctor, 0) - coalesce(v_day_manual, 0),
        2
      );

      if v_day_confirmed is not null and v_day_confirmed > 0 then
        v_balance := round(v_day_confirmed, 2);
        v_last_confirm := v_d;
      else
        v_balance := greatest(v_day_computed, 0);
        if coalesce(v_day_cash, 0) > 0 and coalesce(v_day_manual, 0) = 0 then
          v_unclosed := v_unclosed + 1;
        end if;
      end if;

      if v_d = v_prior_day then
        v_prior_day_cash := coalesce(v_day_cash, 0);
        v_prior_day_doctor := coalesce(v_day_doctor, 0);
        v_prior_day_expense := coalesce(v_day_expense, 0);
        v_prior_day_ending := v_balance;
        v_prior_day_computed_end := greatest(v_day_computed, 0);
        v_prior_day_confirmed := v_day_confirmed;
      end if;

      v_d := v_d + 1;
    end loop;
  end if;

  v_beginning := greatest(round(v_balance, 2), 0);

  if v_prior_day_confirmed is not null and v_prior_day_confirmed > 0 then
    v_beginning_source := 'confirmed_anchor';
  elsif v_last_confirm is not null then
    v_beginning_source := 'computed_carry';
  end if;

  if v_prior_day_confirmed is not null and v_prior_day_confirmed > 0 then
    v_reconcile_gap := round(
      greatest(v_prior_day_computed_end, 0) - v_prior_day_confirmed,
      2
    );
  else
    v_reconcile_gap := 0;
  end if;

  select b.from_ts, b.to_ts into v_from, v_to
  from public.cash_business_day_bounds(p_cash_day) b;

  v_today_cash := public.branch_cash_collected(v_cash_branch, v_from, v_to);
  v_today_expense := public.branch_expense_cash_day(v_cash_branch, p_cash_day);
  v_today_doctor := public.branch_doctor_fees_cash_day(v_cash_branch, v_from, v_to);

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
    'branch_id', v_cash_branch,
    'requested_branch_id', p_branch_id,
    'cash_day', p_cash_day,
    'prior_cash_day', v_prior_day,
    'cash_on_hand_epoch', v_epoch,
    'beginning', v_beginning,
    'beginning_source', v_beginning_source,
    'last_confirmed_date', v_last_confirm,
    'unclosed_days', v_unclosed,
    'carried_balance', v_beginning,
    'prior_day_ending', v_prior_day_ending,
    'prior_day_confirmed_ending', v_prior_day_confirmed,
    'prior_day_computed_ending', greatest(v_prior_day_computed_end, 0),
    'carry_reconcile_gap', v_reconcile_gap,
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
  v_cash_branch uuid;
  v_scope text;
  v_epoch date;
  v_start_day date;
  v_d date;
  v_from timestamptz;
  v_to timestamptz;
  v_balance numeric := 0;
  v_day_cash numeric;
  v_day_expense numeric;
  v_day_doctor numeric;
  v_day_manual numeric;
  v_day_computed numeric;
  v_day_confirmed numeric;
  v_rows jsonb := '[]'::jsonb;
begin
  if p_branch_id is null or p_to_day is null then
    return jsonb_build_object('ok', false, 'error', 'missing branch or date');
  end if;

  if not public.can_read_clinic_branch(p_branch_id) then
    return jsonb_build_object('ok', false, 'error', 'not allowed');
  end if;

  v_cash_branch := public.cash_on_hand_branch_id(p_branch_id);
  v_scope := public.cash_drawer_scope(p_branch_id);
  v_epoch := public.cash_on_hand_epoch_date(v_cash_branch);
  v_start_day := coalesce(v_epoch, p_to_day - 90);

  if v_start_day > p_to_day then
    return jsonb_build_object(
      'ok', true,
      'branch_id', v_cash_branch,
      'epoch_date', v_epoch,
      'from_day', v_start_day,
      'to_day', p_to_day,
      'rows', '[]'::jsonb
    );
  end if;

  v_d := v_start_day;
  while v_d <= p_to_day loop
    select b.from_ts, b.to_ts into v_from, v_to
    from public.cash_business_day_bounds(v_d) b;

    v_day_cash := public.branch_cash_collected(v_cash_branch, v_from, v_to);
    v_day_expense := public.branch_expense_cash_day(v_cash_branch, v_d);
    v_day_doctor := public.branch_doctor_fees_cash_day(v_cash_branch, v_from, v_to);

    select coalesce(c.manual_deducted, 0), nullif(c.confirmed_ending, 0)
    into v_day_manual, v_day_confirmed
    from public.cash_drawer_days c
    where c.scope = v_scope
      and c.date_key = v_d;

    if not found then
      v_day_manual := 0;
      v_day_confirmed := null;
    end if;

    v_day_computed := round(
      v_balance + coalesce(v_day_cash, 0) - coalesce(v_day_expense, 0)
        - coalesce(v_day_doctor, 0) - coalesce(v_day_manual, 0),
      2
    );

    if v_day_confirmed is not null and v_day_confirmed > 0 then
      v_balance := round(v_day_confirmed, 2);
    else
      v_balance := greatest(v_day_computed, 0);
    end if;

    v_rows := v_rows || jsonb_build_array(
      jsonb_build_object(
        'date', v_d,
        'cash_in', round(coalesce(v_day_cash, 0), 2),
        'expense_cash_out', round(coalesce(v_day_expense, 0), 2),
        'doctor_fees_cash_day', round(coalesce(v_day_doctor, 0), 2),
        'manual_deducted', round(coalesce(v_day_manual, 0), 2),
        'computed_ending', greatest(v_day_computed, 0),
        'confirmed_ending', v_day_confirmed,
        'running_ending', v_balance
      )
    );

    v_d := v_d + 1;
  end loop;

  select coalesce(
    jsonb_agg(elem order by (elem->>'date') desc),
    '[]'::jsonb
  )
  into v_rows
  from jsonb_array_elements(v_rows) elem;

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