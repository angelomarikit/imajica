-- Marketing: New vs Existing client at booking (snapshot) + first paid sale (org-wide).
-- - appointments.is_new_client_booking: frozen at insert (reporting)
-- - clients.first_paid_transaction_at: set on first non-Migration payment

alter table public.clients
  add column if not exists first_paid_transaction_at timestamptz;

comment on column public.clients.first_paid_transaction_at is
  'Org-wide first paid clinic sale (any payment_amount > 0); client is Existing after this.';

create index if not exists clients_first_paid_transaction_at_idx
  on public.clients (first_paid_transaction_at)
  where first_paid_transaction_at is not null;

alter table public.appointments
  add column if not exists is_new_client_booking boolean not null default true;

comment on column public.appointments.is_new_client_booking is
  'Marketing snapshot at booking: true = New Client, false = Existing Client (immutable after insert).';

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

create or replace function public.marketing_payment_event_ts(p_payment public.payments)
returns timestamptz
language sql
immutable
as $$
  select coalesce(p_payment.payment_date, p_payment.created_at, now());
$$;

create or replace function public.marketing_client_had_paid_sale_before(
  p_client_id uuid,
  p_before timestamptz
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.sales s
    inner join public.payments p on p.sale_id = s.id
    where s.client_id = p_client_id
      and coalesce(s.lead_source, '') <> 'Migration'
      and coalesce(p.payment_amount, 0) > 0
      and public.marketing_payment_event_ts(p) < p_before
  );
$$;

comment on function public.marketing_client_had_paid_sale_before(uuid, timestamptz) is
  'True when client had a qualifying paid sale (payment_amount > 0) before p_before; excludes Migration sales.';

revoke all on function public.marketing_client_had_paid_sale_before(uuid, timestamptz) from public;
grant execute on function public.marketing_client_had_paid_sale_before(uuid, timestamptz) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Backfill from historical payments
-- ---------------------------------------------------------------------------

update public.clients c
set first_paid_transaction_at = sub.first_ts
from (
  select
    s.client_id,
    min(public.marketing_payment_event_ts(p)) as first_ts
  from public.sales s
  inner join public.payments p on p.sale_id = s.id
  where s.client_id is not null
    and coalesce(s.lead_source, '') <> 'Migration'
    and coalesce(p.payment_amount, 0) > 0
  group by s.client_id
) sub
where c.id = sub.client_id
  and (c.first_paid_transaction_at is null or sub.first_ts < c.first_paid_transaction_at);

update public.appointments a
set is_new_client_booking = not public.marketing_client_had_paid_sale_before(a.client_id, a.created_at)
where a.client_id is not null;

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------

create or replace function public.trg_appointments_marketing_new_client_booking()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_at timestamptz := coalesce(new.created_at, clock_timestamp());
begin
  if new.client_id is not null then
    new.is_new_client_booking := not public.marketing_client_had_paid_sale_before(new.client_id, v_at);
  else
    new.is_new_client_booking := coalesce(new.is_new_client_booking, true);
  end if;
  return new;
end;
$$;

drop trigger if exists appointments_marketing_new_client_booking on public.appointments;
create trigger appointments_marketing_new_client_booking
  before insert on public.appointments
  for each row
  execute function public.trg_appointments_marketing_new_client_booking();

create or replace function public.marketing_apply_first_paid_transaction(
  p_client_id uuid,
  p_event_ts timestamptz
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_client_id is null or p_event_ts is null then
    return;
  end if;
  update public.clients c
  set first_paid_transaction_at = case
    when c.first_paid_transaction_at is null then p_event_ts
    else least(c.first_paid_transaction_at, p_event_ts)
  end
  where c.id = p_client_id;
end;
$$;

create or replace function public.trg_payments_marketing_first_paid_transaction()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_client_id uuid;
  v_ts timestamptz;
begin
  if coalesce(new.payment_amount, 0) <= 0 then
    return new;
  end if;

  select s.client_id
  into v_client_id
  from public.sales s
  where s.id = new.sale_id
    and coalesce(s.lead_source, '') <> 'Migration';

  if v_client_id is null then
    return new;
  end if;

  v_ts := public.marketing_payment_event_ts(new);
  perform public.marketing_apply_first_paid_transaction(v_client_id, v_ts);
  return new;
end;
$$;

drop trigger if exists payments_marketing_first_paid_transaction on public.payments;
create trigger payments_marketing_first_paid_transaction
  after insert or update of payment_amount, payment_date, sale_id
  on public.payments
  for each row
  when (coalesce(new.payment_amount, 0) > 0)
  execute function public.trg_payments_marketing_first_paid_transaction();

-- ---------------------------------------------------------------------------
-- Marketing booking pipeline RPC
-- ---------------------------------------------------------------------------

create or replace function public.marketing_booking_pipeline(
  p_from date,
  p_to date,
  p_branch_id uuid default null
)
returns table (
  appointment_id uuid,
  branch_id uuid,
  branch_name text,
  start_at timestamptz,
  status text,
  bucket text,
  client_id uuid,
  client_name text,
  phone text,
  is_new boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_scope text;
  v_hq uuid := '00000000-0000-0000-0000-000000000001';
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;

  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'invalid date range';
  end if;

  if (p_to - p_from) > 366 then
    raise exception 'date range cannot exceed 366 days';
  end if;

  if public.is_hq() or public.is_marketing() then
    v_scope := 'org';
  elsif public.is_branch_marketing() then
    v_scope := 'branch';
  elsif public.is_csr_marketing() then
    v_scope := 'csr';
  else
    raise exception 'not authorized';
  end if;

  if p_branch_id is not null then
    if v_scope = 'branch' and p_branch_id not in (select public.user_branch_ids()) then
      raise exception 'branch not assigned';
    end if;
    if v_scope = 'csr' and p_branch_id not in (select public.user_csr_branch_ids()) then
      raise exception 'branch not assigned to CSR';
    end if;
  end if;

  return query
  select
    a.id,
    a.branch_id,
    b.name,
    a.start_at,
    a.status,
    case
      when a.status in ('confirmed', 'checked_in', 'in_progress', 'completed') then 'show'
      when a.status in ('cancelled', 'no_show') then 'cancelled'
      when a.status = 'rescheduled' then 'rescheduled'
      else 'pending'
    end,
    a.client_id,
    coalesce(c.full_name, 'Client'),
    coalesce(nullif(trim(c.phone), ''), ''),
    a.is_new_client_booking
  from public.appointments a
  join public.branches b on b.id = a.branch_id
  left join public.clients c on c.id = a.client_id
  where (a.start_at at time zone 'Asia/Manila')::date between p_from and p_to
    and b.id <> v_hq
    and b.branch_type in ('company_owned', 'franchise')
    and (
      (
        p_branch_id is null
        and (
          v_scope = 'org'
          or (v_scope = 'branch' and a.branch_id in (select public.user_branch_ids()))
          or (v_scope = 'csr' and a.branch_id in (select public.user_csr_branch_ids()))
        )
      )
      or (p_branch_id is not null and a.branch_id = p_branch_id)
    )
  order by a.start_at, b.name;
end;
$$;

comment on function public.marketing_booking_pipeline(date, date, uuid) is
  'Bookings in a Manila date range; is_new uses frozen appointments.is_new_client_booking (New vs Existing at booking time).';

-- ---------------------------------------------------------------------------
-- CSR patient lookup: Existing = first paid sale anywhere
-- ---------------------------------------------------------------------------

create or replace function public.csr_lookup_patients(
  p_phone text,
  p_branch_id uuid default null
)
returns table (
  id uuid,
  full_name text,
  phone_masked text,
  preferred_branch_id uuid,
  is_existing boolean,
  registered_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_key text := public.csr_norm_phone(p_phone);
begin
  if not public.is_csr_marketing()
     and not public.is_hq()
     and not public.has_role(array['SUPER_ADMIN', 'HQ_ADMIN']) then
    raise exception 'not authorized';
  end if;

  if v_key = '' or length(v_key) < 7 then
    return;
  end if;

  if p_branch_id is not null
     and public.is_csr_marketing()
     and p_branch_id not in (select public.user_csr_branch_ids()) then
    raise exception 'branch not assigned to CSR';
  end if;

  return query
  select
    c.id,
    c.full_name,
    public.csr_mask_phone(c.phone) as phone_masked,
    c.preferred_branch_id,
    (c.first_paid_transaction_at is not null) as is_existing,
    c.registered_at
  from public.clients c
  where public.csr_norm_phone(c.phone) = v_key
    and (
      public.is_hq()
      or public.has_role(array['SUPER_ADMIN', 'HQ_ADMIN'])
      or c.preferred_branch_id is null
      or c.preferred_branch_id in (select public.user_csr_branch_ids())
      or (
        p_branch_id is not null
        and c.preferred_branch_id = p_branch_id
      )
    )
  order by c.registered_at desc nulls last
  limit 20;
end;
$$;