-- Bacoor (FR02) full booking import from the old platform + booking-accurate dashboard counts.
--
-- 1. clients.legacy_patient_ref — stable link to the old platform patient id (e.g. 'FR02:1009').
-- 2. sales_superseded_archive — JSON snapshot of sales removed because a full import replaces them.
-- 3. Cash on Branch triggers skip per-row refresh while imajica.bulk_import = 'on'
--    (the importer refreshes the register once at the end).
-- 4. import_legacy_branch_sales / archive_superseded_branch_sales — HQ-only batch RPCs.
-- 5. Dashboard RPCs: rows with payment_type 'Installment Payment' still add to sales,
--    but are no longer counted as extra bookings or patients.
-- 6. branch_booking_list — server-paginated Booking List (full history, one row per booking).

-- ---------------------------------------------------------------------------
-- 1. Legacy patient link
-- ---------------------------------------------------------------------------
alter table public.clients
  add column if not exists legacy_patient_ref text;

comment on column public.clients.legacy_patient_ref is
  'Old platform patient id, prefixed with branch code (e.g. FR02:1009). Import key.';

create unique index if not exists clients_legacy_patient_ref_uidx
  on public.clients (legacy_patient_ref)
  where legacy_patient_ref is not null;

create index if not exists sales_branch_booking_ref_idx
  on public.sales (branch_id, booking_ref);

-- ---------------------------------------------------------------------------
-- 2. Archive of superseded sales
-- ---------------------------------------------------------------------------
create table if not exists public.sales_superseded_archive (
  id uuid primary key,
  branch_id uuid not null,
  invoice_number text,
  reason text not null,
  archived_at timestamptz not null default now(),
  archived_by uuid default auth.uid(),
  sale jsonb not null,
  items jsonb not null default '[]'::jsonb,
  payments jsonb not null default '[]'::jsonb,
  commissions jsonb not null default '[]'::jsonb
);

create index if not exists sales_superseded_archive_branch_idx
  on public.sales_superseded_archive (branch_id, archived_at desc);

alter table public.sales_superseded_archive enable row level security;

drop policy if exists sales_superseded_archive_hq_select on public.sales_superseded_archive;
create policy sales_superseded_archive_hq_select
  on public.sales_superseded_archive for select to authenticated
  using (public.is_hq());

grant select on public.sales_superseded_archive to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Cash on Branch triggers: bulk-import bypass
-- ---------------------------------------------------------------------------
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
  if coalesce(current_setting('imajica.bulk_import', true), '') = 'on' then
    return coalesce(new, old);
  end if;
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
  if coalesce(current_setting('imajica.bulk_import', true), '') = 'on' then
    return coalesce(new, old);
  end if;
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

-- ---------------------------------------------------------------------------
-- 4a. Batch import (idempotent upsert keyed on deterministic ids)
-- ---------------------------------------------------------------------------
create or replace function public.import_legacy_branch_sales(
  p_branch_id uuid,
  p_sales jsonb,
  p_items jsonb,
  p_payments jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sale_ids uuid[];
  v_sales int := 0;
  v_items int := 0;
  v_payments int := 0;
begin
  if auth.uid() is null or not public.is_hq() then
    return jsonb_build_object('ok', false, 'error', 'HQ only');
  end if;
  if p_branch_id is null or not exists (select 1 from public.branches b where b.id = p_branch_id) then
    return jsonb_build_object('ok', false, 'error', 'unknown branch');
  end if;

  perform set_config('imajica.bulk_import', 'on', true);

  insert into public.sales (
    id, client_id, branch_id, staff_id, subtotal, discount, tax, total_amount, status, created_at,
    invoice_number, payment_type, booking_ref, staff_name, lead_source, contract_amount,
    is_doctors_procedure, doctor_fee_amount, clinic_net_amount, payment_methods
  )
  select
    x.id, x.client_id, p_branch_id, x.staff_id, x.subtotal, 0, 0, x.total_amount, x.status, x.created_at,
    x.invoice_number, x.payment_type, x.booking_ref, x.staff_name, x.lead_source, x.contract_amount,
    false, 0, null, x.payment_methods
  from jsonb_to_recordset(coalesce(p_sales, '[]'::jsonb)) as x(
    id uuid, client_id uuid, staff_id uuid, subtotal numeric, total_amount numeric, status text,
    created_at timestamptz, invoice_number text, payment_type text, booking_ref text,
    staff_name text, lead_source text, contract_amount numeric, payment_methods text[]
  )
  on conflict (id) do update set
    client_id = excluded.client_id,
    branch_id = excluded.branch_id,
    staff_id = excluded.staff_id,
    subtotal = excluded.subtotal,
    discount = 0,
    tax = 0,
    total_amount = excluded.total_amount,
    status = excluded.status,
    created_at = excluded.created_at,
    invoice_number = excluded.invoice_number,
    payment_type = excluded.payment_type,
    booking_ref = excluded.booking_ref,
    staff_name = excluded.staff_name,
    lead_source = excluded.lead_source,
    contract_amount = excluded.contract_amount,
    is_doctors_procedure = false,
    doctor_fee_amount = 0,
    clinic_net_amount = null,
    payment_methods = excluded.payment_methods;
  get diagnostics v_sales = row_count;

  select coalesce(array_agg((e->>'id')::uuid), '{}')
  into v_sale_ids
  from jsonb_array_elements(coalesce(p_sales, '[]'::jsonb)) e;

  delete from public.sale_items i
  where i.sale_id = any(v_sale_ids)
    and i.id not in (
      select (e->>'id')::uuid from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) e
    );

  insert into public.sale_items (
    id, sale_id, item_type, name, quantity, unit_price, discount, line_total, unit_cost, sku
  )
  select x.id, x.sale_id, x.item_type, x.name, x.quantity, x.unit_price, 0, x.line_total, 0, x.sku
  from jsonb_to_recordset(coalesce(p_items, '[]'::jsonb)) as x(
    id uuid, sale_id uuid, item_type text, name text, quantity int,
    unit_price numeric, line_total numeric, sku text
  )
  where x.sale_id = any(v_sale_ids)
  on conflict (id) do update set
    sale_id = excluded.sale_id,
    item_type = excluded.item_type,
    name = excluded.name,
    quantity = excluded.quantity,
    unit_price = excluded.unit_price,
    discount = 0,
    line_total = excluded.line_total,
    sku = excluded.sku;
  get diagnostics v_items = row_count;

  delete from public.payments p
  where p.sale_id = any(v_sale_ids)
    and p.id not in (
      select (e->>'id')::uuid from jsonb_array_elements(coalesce(p_payments, '[]'::jsonb)) e
    );

  insert into public.payments (
    id, sale_id, provider, payment_reference, payment_method, payment_status, payment_amount, payment_date
  )
  select x.id, x.sale_id, 'legacy_import', x.payment_reference, x.payment_method, x.payment_status,
    x.payment_amount, x.payment_date
  from jsonb_to_recordset(coalesce(p_payments, '[]'::jsonb)) as x(
    id uuid, sale_id uuid, payment_reference text, payment_method text, payment_status text,
    payment_amount numeric, payment_date timestamptz
  )
  where x.sale_id = any(v_sale_ids)
  on conflict (id) do update set
    sale_id = excluded.sale_id,
    provider = excluded.provider,
    payment_reference = excluded.payment_reference,
    payment_method = excluded.payment_method,
    payment_status = excluded.payment_status,
    payment_amount = excluded.payment_amount,
    payment_date = excluded.payment_date;
  get diagnostics v_payments = row_count;

  return jsonb_build_object('ok', true, 'sales', v_sales, 'items', v_items, 'payments', v_payments);
end;
$$;

revoke all on function public.import_legacy_branch_sales(uuid, jsonb, jsonb, jsonb) from public;
grant execute on function public.import_legacy_branch_sales(uuid, jsonb, jsonb, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- 4b. Archive + remove sales that a full import replaces (batched)
-- ---------------------------------------------------------------------------
create or replace function public.archive_superseded_branch_sales(
  p_branch_id uuid,
  p_keep_invoice_prefix text,
  p_cutoff timestamptz,
  p_reason text,
  p_limit int default 300
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids uuid[];
  v_done int := 0;
  v_remaining int := 0;
begin
  if auth.uid() is null or not public.is_hq() then
    return jsonb_build_object('ok', false, 'error', 'HQ only');
  end if;
  if p_branch_id is null or coalesce(trim(p_keep_invoice_prefix), '') = '' or p_cutoff is null then
    return jsonb_build_object('ok', false, 'error', 'branch, keep prefix and cutoff are required');
  end if;

  perform set_config('imajica.bulk_import', 'on', true);

  select coalesce(array_agg(s.id), '{}')
  into v_ids
  from (
    select s.id
    from public.sales s
    where s.branch_id = p_branch_id
      and s.created_at < p_cutoff
      and coalesce(s.invoice_number, '') not like p_keep_invoice_prefix || '%'
    order by s.created_at
    limit greatest(1, least(coalesce(p_limit, 300), 1000))
  ) s;

  insert into public.sales_superseded_archive (id, branch_id, invoice_number, reason, sale, items, payments, commissions)
  select
    s.id,
    s.branch_id,
    s.invoice_number,
    coalesce(nullif(trim(p_reason), ''), 'superseded'),
    to_jsonb(s),
    coalesce((select jsonb_agg(to_jsonb(i)) from public.sale_items i where i.sale_id = s.id), '[]'::jsonb),
    coalesce((select jsonb_agg(to_jsonb(p)) from public.payments p where p.sale_id = s.id), '[]'::jsonb),
    coalesce((select jsonb_agg(to_jsonb(c)) from public.commissions c where c.source_sale_id = s.id), '[]'::jsonb)
  from public.sales s
  where s.id = any(v_ids)
  on conflict (id) do nothing;

  delete from public.sales s where s.id = any(v_ids);
  get diagnostics v_done = row_count;

  select count(*)
  into v_remaining
  from public.sales s
  where s.branch_id = p_branch_id
    and s.created_at < p_cutoff
    and coalesce(s.invoice_number, '') not like p_keep_invoice_prefix || '%';

  return jsonb_build_object('ok', true, 'archived', v_done, 'remaining', v_remaining);
end;
$$;

revoke all on function public.archive_superseded_branch_sales(uuid, text, timestamptz, text, int) from public;
grant execute on function public.archive_superseded_branch_sales(uuid, text, timestamptz, text, int) to authenticated;

-- ---------------------------------------------------------------------------
-- 5a. Clinic dashboard: installment payments add to sales, not to bookings / patients
-- ---------------------------------------------------------------------------
create or replace function public.branch_dashboard_sales_summary(
  p_branch_id uuid,
  p_from date,
  p_to date,
  p_today date default (timezone('Asia/Manila', now()))::date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_ok boolean;
  v_month_start date;
  v_range_sales numeric := 0;
  v_today_sales numeric := 0;
  v_month_sales numeric := 0;
  v_range_gross numeric := 0;
  v_today_gross numeric := 0;
  v_month_gross numeric := 0;
  v_doctor_fees numeric := 0;
  v_range_count int := 0;
  v_today_count int := 0;
  v_patients int := 0;
  v_bookings int := 0;
  v_latest date;
begin
  if p_branch_id is null or p_from is null or p_to is null then
    return jsonb_build_object('ok', false, 'error', 'branch_id, from, and to are required');
  end if;

  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'session expired');
  end if;

  v_ok := public.can_read_clinic_branch(p_branch_id);

  if not v_ok then
    return jsonb_build_object('ok', false, 'error', 'not allowed for this branch');
  end if;

  v_month_start := date_trunc('month', p_to)::date;

  select
    coalesce(sum(
      case
        when coalesce(s.is_doctors_procedure, false)
          then coalesce(s.clinic_net_amount, round(s.total_amount * 0.8, 2))
        else s.total_amount
      end
    ) filter (
      where (timezone('Asia/Manila', s.created_at))::date between p_from and p_to
    ), 0),
    coalesce(sum(s.total_amount) filter (
      where (timezone('Asia/Manila', s.created_at))::date between p_from and p_to
    ), 0),
    coalesce(count(*) filter (
      where (timezone('Asia/Manila', s.created_at))::date between p_from and p_to
    ), 0),
    coalesce(sum(
      case
        when coalesce(s.is_doctors_procedure, false)
          then coalesce(s.clinic_net_amount, round(s.total_amount * 0.8, 2))
        else s.total_amount
      end
    ) filter (
      where (timezone('Asia/Manila', s.created_at))::date = p_today
    ), 0),
    coalesce(sum(s.total_amount) filter (
      where (timezone('Asia/Manila', s.created_at))::date = p_today
    ), 0),
    coalesce(count(*) filter (
      where (timezone('Asia/Manila', s.created_at))::date = p_today
    ), 0),
    coalesce(sum(
      case
        when coalesce(s.is_doctors_procedure, false)
          then coalesce(s.clinic_net_amount, round(s.total_amount * 0.8, 2))
        else s.total_amount
      end
    ) filter (
      where (timezone('Asia/Manila', s.created_at))::date >= v_month_start
        and (timezone('Asia/Manila', s.created_at))::date <= p_to
    ), 0),
    coalesce(sum(s.total_amount) filter (
      where (timezone('Asia/Manila', s.created_at))::date >= v_month_start
        and (timezone('Asia/Manila', s.created_at))::date <= p_to
    ), 0),
    coalesce(sum(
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
      end
    ) filter (
      where (timezone('Asia/Manila', s.created_at))::date between p_from and p_to
    ), 0),
    count(distinct s.client_id) filter (
      where (timezone('Asia/Manila', s.created_at))::date between p_from and p_to
        and s.client_id is not null
        and lower(coalesce(s.payment_type, '')) <> 'installment payment'
    ),
    count(distinct coalesce(nullif(s.booking_ref, ''), nullif(s.invoice_number, ''), s.id::text))
      filter (
        where (timezone('Asia/Manila', s.created_at))::date between p_from and p_to
          and lower(coalesce(s.payment_type, '')) <> 'installment payment'
      )
  into
    v_range_sales,
    v_range_gross,
    v_range_count,
    v_today_sales,
    v_today_gross,
    v_today_count,
    v_month_sales,
    v_month_gross,
    v_doctor_fees,
    v_patients,
    v_bookings
  from public.sales s
  where s.branch_id = p_branch_id
    and coalesce(s.lead_source, '') <> 'Migration';

  select max((timezone('Asia/Manila', s.created_at))::date)
  into v_latest
  from public.sales s
  where s.branch_id = p_branch_id
    and coalesce(s.lead_source, '') <> 'Migration';

  return jsonb_build_object(
    'ok', true,
    'branch_id', p_branch_id,
    'from', p_from,
    'to', p_to,
    'today', p_today,
    'range_sales', v_range_sales,
    'range_gross', v_range_gross,
    'range_count', v_range_count,
    'today_sales', v_today_sales,
    'today_gross', v_today_gross,
    'today_count', v_today_count,
    'month_sales', v_month_sales,
    'month_gross', v_month_gross,
    'doctor_fees', v_doctor_fees,
    'month_label', to_char(v_month_start, 'FMMonth YYYY'),
    'patients', coalesce(v_patients, 0),
    'bookings', coalesce(v_bookings, 0),
    'latest_sale_date', v_latest
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 5b. HQ All Branches dashboard: same counting rule
-- ---------------------------------------------------------------------------
create or replace function public.org_dashboard_sales_by_branch(
  p_from date,
  p_to date,
  p_today date default (timezone('Asia/Manila', now()))::date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_ok boolean;
  v_cash_from timestamptz;
  v_cash_to timestamptz;
  v_rows jsonb := '[]'::jsonb;
begin
  if p_from is null or p_to is null then
    return jsonb_build_object('ok', false, 'error', 'from and to are required');
  end if;

  v_ok := public.is_hq()
    or public.is_people_ops()
    or public.is_operations_manager()
    or public.has_role(array['SUPER_ADMIN', 'HQ_ADMIN']);

  if not v_ok then
    return jsonb_build_object('ok', false, 'error', 'not allowed');
  end if;

  v_cash_from := ((p_today::text || ' 08:00:00')::timestamp at time zone 'Asia/Manila');
  v_cash_to := v_cash_from + interval '1 day';

  select coalesce(jsonb_agg(row_json order by clinic_net desc, branch_name), '[]'::jsonb)
  into v_rows
  from (
    select
      b.id as branch_id,
      b.name as branch_name,
      coalesce(sum(
        case
          when coalesce(s.is_doctors_procedure, false)
            then coalesce(s.clinic_net_amount, round(s.total_amount * 0.8, 2))
          else s.total_amount
        end
      ) filter (
        where s.id is not null
          and (timezone('Asia/Manila', s.created_at))::date between p_from and p_to
      ), 0) as clinic_net,
      coalesce(sum(s.total_amount) filter (
        where s.id is not null
          and (timezone('Asia/Manila', s.created_at))::date between p_from and p_to
      ), 0) as gross,
      coalesce(sum(
        case
          when coalesce(s.is_doctors_procedure, false)
            then coalesce(s.clinic_net_amount, round(s.total_amount * 0.8, 2))
          else s.total_amount
        end
      ) filter (
        where s.id is not null
          and (timezone('Asia/Manila', s.created_at))::date = p_today
      ), 0) as today_clinic_net,
      coalesce(sum(s.total_amount) filter (
        where s.id is not null
          and (timezone('Asia/Manila', s.created_at))::date = p_today
      ), 0) as today_gross,
      coalesce(sum(
        case
          when coalesce(s.is_doctors_procedure, false)
            then coalesce(s.clinic_net_amount, round(s.total_amount * 0.8, 2))
          else s.total_amount
        end
      ) filter (
        where s.id is not null
          and (timezone('Asia/Manila', s.created_at))::date >= date_trunc('month', p_to)::date
          and (timezone('Asia/Manila', s.created_at))::date <= p_to
      ), 0) as month_clinic_net,
      coalesce(sum(s.total_amount) filter (
        where s.id is not null
          and (timezone('Asia/Manila', s.created_at))::date >= date_trunc('month', p_to)::date
          and (timezone('Asia/Manila', s.created_at))::date <= p_to
      ), 0) as month_gross,
      coalesce(sum(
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
        end
      ) filter (
        where s.id is not null
          and (timezone('Asia/Manila', s.created_at))::date between p_from and p_to
      ), 0) as doctor_fees,
      coalesce((
        select sum(p.payment_amount)
        from public.payments p
        inner join public.sales s2 on s2.id = p.sale_id
        where s2.branch_id = b.id
          and coalesce(s2.lead_source, '') <> 'Migration'
          and s2.created_at >= v_cash_from
          and s2.created_at < v_cash_to
          and lower(replace(replace(trim(coalesce(p.payment_method, '')), ' ', '_'), '-', '_')) = 'cash'
          and lower(coalesce(p.payment_status, '')) not in ('failed', 'cancelled', 'refunded')
      ), 0) as cash_today,
      coalesce(count(s.id) filter (
        where s.id is not null
          and (timezone('Asia/Manila', s.created_at))::date between p_from and p_to
      ), 0) as sale_count,
      count(distinct coalesce(nullif(s.booking_ref, ''), nullif(s.invoice_number, ''), s.id::text))
        filter (
          where s.id is not null
            and (timezone('Asia/Manila', s.created_at))::date between p_from and p_to
            and lower(coalesce(s.payment_type, '')) <> 'installment payment'
        ) as booking_count,
      count(distinct s.client_id) filter (
        where s.id is not null
          and (timezone('Asia/Manila', s.created_at))::date between p_from and p_to
          and s.client_id is not null
          and lower(coalesce(s.payment_type, '')) <> 'installment payment'
      ) as patient_count
    from public.branches b
    left join public.sales s
      on s.branch_id = b.id
      and coalesce(s.lead_source, '') <> 'Migration'
    where b.status = 'active'
      and coalesce(b.branch_type, 'clinic') <> 'warehouse'
      and b.code is distinct from 'HQ'
    group by b.id, b.name
  ) t
  cross join lateral (
    select jsonb_build_object(
      'branch_id', t.branch_id,
      'branch_name', t.branch_name,
      'clinic_net', t.clinic_net,
      'gross', t.gross,
      'today_clinic_net', t.today_clinic_net,
      'today_gross', t.today_gross,
      'month_clinic_net', t.month_clinic_net,
      'month_gross', t.month_gross,
      'doctor_fees', t.doctor_fees,
      'cash_today', t.cash_today,
      'sale_count', t.sale_count,
      'booking_count', t.booking_count,
      'patient_count', t.patient_count
    ) as row_json
  ) j;

  return jsonb_build_object(
    'ok', true,
    'from', p_from,
    'to', p_to,
    'today', p_today,
    'branches', coalesce(v_rows, '[]'::jsonb)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. Booking List — one row per booking (booking_ref), full history, paginated
-- ---------------------------------------------------------------------------
create or replace function public.branch_booking_list(
  p_branch_id uuid,
  p_search text default null,
  p_limit int default 25,
  p_offset int default 0
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_limit int := greatest(1, least(coalesce(p_limit, 25), 200));
  v_offset int := greatest(0, coalesce(p_offset, 0));
  v_q text := nullif(trim(coalesce(p_search, '')), '');
  v_rows jsonb;
  v_total int;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'session expired');
  end if;
  if p_branch_id is null then
    if not (public.is_hq() or public.is_people_ops() or public.is_operations_manager()) then
      return jsonb_build_object('ok', false, 'error', 'not allowed');
    end if;
  elsif not public.can_read_clinic_branch(p_branch_id) then
    return jsonb_build_object('ok', false, 'error', 'not allowed for this branch');
  end if;

  if v_q is not null then
    v_q := '%' || replace(replace(v_q, '%', '\%'), '_', '\_') || '%';
  end if;

  with s as (
    select
      s.*,
      coalesce(nullif(s.booking_ref, ''), nullif(s.invoice_number, ''), s.id::text) as bkey,
      lower(coalesce(s.payment_type, '')) = 'installment payment' as is_inst
    from public.sales s
    where (p_branch_id is null or s.branch_id = p_branch_id)
      and coalesce(s.lead_source, '') <> 'Migration'
  ),
  g as (
    select s.bkey, bool_or(not s.is_inst) as has_booking
    from s
    group by s.bkey
  ),
  agg as (
    select
      s.bkey,
      min(s.created_at) filter (where not s.is_inst or not g.has_booking) as booked_at,
      (array_agg(s.id order by s.created_at) filter (where not s.is_inst or not g.has_booking))[1] as head_id,
      array_agg(s.id) filter (where not s.is_inst or not g.has_booking) as booking_ids,
      array_agg(s.id) as all_ids,
      coalesce(sum(s.total_amount) filter (where not s.is_inst or not g.has_booking), 0) as gross,
      coalesce(sum(
        case
          when coalesce(s.is_doctors_procedure, false)
            then coalesce(s.clinic_net_amount, round(s.total_amount * 0.8, 2))
          else s.total_amount
        end
      ) filter (where not s.is_inst or not g.has_booking), 0) as clinic_net,
      coalesce(sum(s.total_amount) filter (where s.is_inst and g.has_booking), 0) as installments_paid,
      bool_and(s.status = 'paid') filter (where not s.is_inst or not g.has_booking) as all_paid,
      max(s.contract_amount) as contract_amount,
      bool_or(coalesce(s.is_doctors_procedure, false)) as is_doctors_procedure
    from s
    join g on g.bkey = s.bkey
    group by s.bkey
  ),
  filtered as (
    select a.*, h.client_id, h.branch_id, h.invoice_number, h.staff_name, h.status as head_status,
      h.payment_type, h.doctor_name, h.payment_methods as header_methods, c.full_name as client_name
    from agg a
    join public.sales h on h.id = a.head_id
    left join public.clients c on c.id = h.client_id
    where v_q is null
      or a.bkey ilike v_q
      or coalesce(h.invoice_number, '') ilike v_q
      or coalesce(c.full_name, '') ilike v_q
      or coalesce(h.staff_name, '') ilike v_q
      or exists (
        select 1 from public.sale_items i
        where i.sale_id = any(a.booking_ids) and i.name ilike v_q
      )
  ),
  counted as (
    select f.*, count(*) over () as total_count
    from filtered f
    order by f.booked_at desc, f.bkey desc
    limit v_limit offset v_offset
  )
  select
    coalesce(jsonb_agg(
      jsonb_build_object(
        'booking_key', p.bkey,
        'invoice_ref', coalesce(p.invoice_number, p.bkey),
        'client_id', p.client_id,
        'client_name', coalesce(p.client_name, 'Client'),
        'branch_id', p.branch_id,
        'branch_name', (select b.name from public.branches b where b.id = p.branch_id),
        'staff_name', p.staff_name,
        'booked_at', p.booked_at,
        'status', case when p.all_paid then 'Paid' when p.head_status = 'pending' then 'Pending' else p.head_status end,
        'gross', p.gross,
        'clinic_net', p.clinic_net,
        'installments_paid', p.installments_paid,
        'contract_amount', p.contract_amount,
        'payment_type', p.payment_type,
        'is_doctors_procedure', p.is_doctors_procedure,
        'doctor_name', p.doctor_name,
        'sale_ids', to_jsonb(p.all_ids),
        'services', (
          select string_agg(
            case when i.item_type = 'package' then 'Package: ' else 'Service: ' end || i.name,
            ', ' order by i.name
          )
          from public.sale_items i
          where i.sale_id = any(p.booking_ids) and i.item_type <> 'product'
        ),
        'products', (
          select string_agg(i.name, ', ' order by i.name)
          from public.sale_items i
          where i.sale_id = any(p.booking_ids) and i.item_type = 'product'
        ),
        'payment_methods', coalesce(
          (
            select jsonb_agg(distinct pm.payment_method)
            from public.payments pm
            where pm.sale_id = any(p.booking_ids)
              and coalesce(pm.payment_method, '') <> ''
          ),
          to_jsonb(p.header_methods)
        )
      )
      order by p.booked_at desc, p.bkey desc
    ), '[]'::jsonb),
    max(p.total_count)
  into v_rows, v_total
  from counted p;

  if v_total is null then
    select count(*) into v_total
    from (
      select 1
      from public.sales s
      where (p_branch_id is null or s.branch_id = p_branch_id)
        and coalesce(s.lead_source, '') <> 'Migration'
        and v_q is null
      group by coalesce(nullif(s.booking_ref, ''), nullif(s.invoice_number, ''), s.id::text)
    ) t;
  end if;

  return jsonb_build_object('ok', true, 'total', coalesce(v_total, 0), 'rows', v_rows);
end;
$$;

revoke all on function public.branch_booking_list(uuid, text, int, int) from public;
grant execute on function public.branch_booking_list(uuid, text, int, int) to authenticated;
