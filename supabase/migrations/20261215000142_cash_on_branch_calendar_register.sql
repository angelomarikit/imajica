-- Cash on Branch: calendar-day (midnight Manila) register — greenfield COH rules.
-- Cash in = cash payment_amount by payment Manila date.
-- Doctor fees = full doctor_fee_amount on doctor-procedure sales (not capped by cash tender).
-- Expenses = branch_expense_cash_day. Manual = branch_cash_deductions.

create or replace function public.manila_calendar_day_bounds(p_day date)
returns table (from_ts timestamptz, to_ts timestamptz)
language sql
immutable
as $$
  select
    (p_day::text || 'T00:00:00+08:00')::timestamptz,
    ((p_day + 1)::text || 'T00:00:00+08:00')::timestamptz;
$$;

comment on function public.manila_calendar_day_bounds(date) is
  'Inclusive start / exclusive end for Manila calendar day D (midnight rollover, not 8:00 AM).';

grant execute on function public.manila_calendar_day_bounds(date) to authenticated;

create or replace function public.branch_cash_on_branch_cash_in(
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

  return coalesce((
    select sum(p.payment_amount)
    from public.payments p
    inner join public.sales s on s.id = p.sale_id
    where public.cash_on_hand_branch_id(s.branch_id) = v_branch
      and coalesce(s.lead_source, '') <> 'Migration'
      and lower(replace(replace(trim(coalesce(p.payment_method, '')), ' ', '_'), '-', '_')) = 'cash'
      and lower(coalesce(p.payment_status, '')) not in ('failed', 'cancelled', 'refunded')
      and coalesce(p.payment_date, p.created_at) >= p_from
      and coalesce(p.payment_date, p.created_at) < p_to
  ), 0);
end;
$$;

grant execute on function public.branch_cash_on_branch_cash_in(uuid, timestamptz, timestamptz) to authenticated;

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

  return coalesce((
    select sum(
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
      end
    )
    from public.sales s
    where public.cash_on_hand_branch_id(s.branch_id) = v_branch
      and coalesce(s.lead_source, '') <> 'Migration'
      and coalesce(s.is_doctors_procedure, false) = true
      and s.created_at >= p_from
      and s.created_at < p_to
  ), 0);
end;
$$;

comment on function public.branch_cash_on_branch_doctor_fees(uuid, timestamptz, timestamptz) is
  'Full doctor fee hits physical drawer for the calendar day of sale (even if customer paid card/QR).';

grant execute on function public.branch_cash_on_branch_doctor_fees(uuid, timestamptz, timestamptz) to authenticated;

create table if not exists public.branch_cash_deductions (
  id uuid primary key default gen_random_uuid(),
  branch_id uuid not null references public.branches (id) on delete cascade,
  business_date date not null,
  amount numeric(14, 2) not null check (amount > 0),
  performed_by_staff_id uuid references public.staff (id) on delete set null,
  note text,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists branch_cash_deductions_branch_date_idx
  on public.branch_cash_deductions (branch_id, business_date desc);

comment on table public.branch_cash_deductions is
  'Manual cash removed from branch drawer (bank/remittance); attributed to staff on Cash on Branch.';

alter table public.branch_cash_deductions enable row level security;

drop policy if exists branch_cash_deductions_select on public.branch_cash_deductions;
create policy branch_cash_deductions_select
  on public.branch_cash_deductions for select to authenticated
  using (public.can_read_clinic_branch(branch_id));

drop policy if exists branch_cash_deductions_insert on public.branch_cash_deductions;
create policy branch_cash_deductions_insert
  on public.branch_cash_deductions for insert to authenticated
  with check (public.can_read_clinic_branch(branch_id));

create or replace function public.branch_cash_on_branch_manual_day(
  p_branch_id uuid,
  p_day date
)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(d.amount), 0)
  from public.branch_cash_deductions d
  where public.cash_on_hand_branch_id(d.branch_id) = public.cash_on_hand_branch_id(p_branch_id)
    and d.business_date = p_day;
$$;

create table if not exists public.branch_cash_register_days (
  branch_id uuid not null references public.branches (id) on delete cascade,
  business_date date not null,
  cash_in numeric(14, 2) not null default 0,
  doctor_fees_out numeric(14, 2) not null default 0,
  expense_cash_out numeric(14, 2) not null default 0,
  manual_deductions numeric(14, 2) not null default 0,
  computed_ending numeric(14, 2) not null default 0,
  refreshed_at timestamptz not null default now(),
  constraint branch_cash_register_days_pkey primary key (branch_id, business_date)
);

create index if not exists branch_cash_register_days_branch_date_desc_idx
  on public.branch_cash_register_days (branch_id, business_date desc);

comment on table public.branch_cash_register_days is
  'Cash on Branch calendar-day register (midnight Manila). Independent of cash_till_days.';

alter table public.branch_cash_register_days enable row level security;

drop policy if exists branch_cash_register_days_select on public.branch_cash_register_days;
create policy branch_cash_register_days_select
  on public.branch_cash_register_days for select to authenticated
  using (public.can_read_clinic_branch(branch_id));

grant select on public.branch_cash_register_days to authenticated;

create or replace function public.refresh_branch_cash_register_days(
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
  v_branch uuid;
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
  if p_branch_id is null or p_from_day is null or p_to_day is null or p_from_day > p_to_day then
    return;
  end if;

  v_branch := public.cash_on_hand_branch_id(p_branch_id);
  v_epoch := public.cash_on_hand_epoch_date(v_branch);
  v_start_day := greatest(p_from_day, coalesce(v_epoch, p_from_day));

  if v_start_day > p_to_day then
    return;
  end if;

  select t.computed_ending
  into v_prev_ending
  from public.branch_cash_register_days t
  where t.branch_id = v_branch
    and t.business_date = v_start_day - 1;

  v_balance := coalesce(v_prev_ending, 0);

  v_d := v_start_day;
  while v_d <= p_to_day loop
    select b.from_ts, b.to_ts into v_from, v_to
    from public.manila_calendar_day_bounds(v_d) b;

    v_cash_in := public.branch_cash_on_branch_cash_in(v_branch, v_from, v_to);
    v_doctor := public.branch_cash_on_branch_doctor_fees(v_branch, v_from, v_to);
    v_expense := public.branch_expense_cash_day(v_branch, v_d);
    v_manual := public.branch_cash_on_branch_manual_day(v_branch, v_d);

    v_day_end := greatest(
      round(v_balance + coalesce(v_cash_in, 0) - coalesce(v_doctor, 0)
        - coalesce(v_expense, 0) - coalesce(v_manual, 0), 2),
      0
    );

    insert into public.branch_cash_register_days (
      branch_id,
      business_date,
      cash_in,
      doctor_fees_out,
      expense_cash_out,
      manual_deductions,
      computed_ending,
      refreshed_at
    )
    values (
      v_branch,
      v_d,
      coalesce(v_cash_in, 0),
      coalesce(v_doctor, 0),
      coalesce(v_expense, 0),
      coalesce(v_manual, 0),
      v_day_end,
      now()
    )
    on conflict (branch_id, business_date) do update set
      cash_in = excluded.cash_in,
      doctor_fees_out = excluded.doctor_fees_out,
      expense_cash_out = excluded.expense_cash_out,
      manual_deductions = excluded.manual_deductions,
      computed_ending = excluded.computed_ending,
      refreshed_at = now();

    v_balance := v_day_end;
    v_d := v_d + 1;
  end loop;
end;
$$;

grant execute on function public.refresh_branch_cash_register_days(uuid, date, date) to authenticated;
grant execute on function public.branch_cash_on_branch_manual_day(uuid, date) to authenticated;