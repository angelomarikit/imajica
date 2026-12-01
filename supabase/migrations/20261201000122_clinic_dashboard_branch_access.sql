-- Clinic dashboards (Lipa and the other branches) returned
-- "not allowed for this branch" on desktop when the browser asked for a
-- different UUID than user_roles.branch_id — a second local clinic row, or a
-- shortcut login whose role row still pointed at HQ / another id.
-- Tablet browsers without that cached branch id kept working.
-- Same clinic name, the profile's preferred clinic, or the clinic shortcut
-- email may read that clinic. Role rows are then pointed at the canonical id.

create or replace function public.clinic_name_key(p_name text)
returns text
language sql
immutable
as $$
  select regexp_replace(
    translate(lower(coalesce(p_name, '')), 'áéíóúñÁÉÍÓÚÑ', 'aeiounaeioun'),
    '[^a-z0-9]',
    '',
    'g'
  );
$$;

create or replace function public.canonical_clinic_id(p_branch_id uuid)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select case public.clinic_name_key(b.name)
    when 'sanmateo' then '22222222-2222-2222-2222-222222222201'::uuid
    when 'sanmateorizal' then '22222222-2222-2222-2222-222222222201'::uuid
    when 'br01' then '22222222-2222-2222-2222-222222222201'::uuid
    when 'cainta' then '22222222-2222-2222-2222-222222222202'::uuid
    when 'caintarizal' then '22222222-2222-2222-2222-222222222202'::uuid
    when 'br02' then '22222222-2222-2222-2222-222222222202'::uuid
    when 'pasig' then '22222222-2222-2222-2222-222222222203'::uuid
    when 'pasigcity' then '22222222-2222-2222-2222-222222222203'::uuid
    when 'br03' then '22222222-2222-2222-2222-222222222203'::uuid
    when 'lipa' then '22222222-2222-2222-2222-222222222204'::uuid
    when 'lipabatangas' then '22222222-2222-2222-2222-222222222204'::uuid
    when 'br04' then '22222222-2222-2222-2222-222222222204'::uuid
    when 'dasma' then '22222222-2222-2222-2222-222222222205'::uuid
    when 'dasmarinas' then '22222222-2222-2222-2222-222222222205'::uuid
    when 'dasmarinascavite' then '22222222-2222-2222-2222-222222222205'::uuid
    when 'fr01' then '22222222-2222-2222-2222-222222222205'::uuid
    when 'bacoor' then '22222222-2222-2222-2222-222222222206'::uuid
    when 'bacoorcavite' then '22222222-2222-2222-2222-222222222206'::uuid
    when 'fr02' then '22222222-2222-2222-2222-222222222206'::uuid
    else null
  end
  from public.branches b
  where b.id = p_branch_id;
$$;

create or replace function public.can_read_clinic_branch(p_branch_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_canon uuid;
  v_email text;
  v_shortcut uuid;
begin
  if p_branch_id is null or auth.uid() is null then
    return false;
  end if;

  if public.is_hq()
    or public.is_people_ops()
    or public.is_operations_manager()
    or public.has_role(array['SUPER_ADMIN', 'HQ_ADMIN'])
    or p_branch_id in (select public.user_branch_ids())
    or p_branch_id in (select public.user_clinic_branch_ids())
  then
    return true;
  end if;

  if exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.preferred_branch_id = p_branch_id
  ) then
    return true;
  end if;

  v_canon := public.canonical_clinic_id(p_branch_id);
  if v_canon is not null and exists (
    select 1
    from public.user_roles ur
    where ur.user_id = auth.uid()
      and ur.branch_id is not null
      and (
        public.canonical_clinic_id(ur.branch_id) = v_canon
        or ur.branch_id = v_canon
      )
  ) then
    return true;
  end if;

  -- Official clinic logins (lipa@, cainta@, and the other shortcut emails).
  -- Looked up in SELECT, not inside IF, because IF stops at the first THEN.
  select lower(split_part(coalesce(p.email, ''), '@', 1))
  into v_email
  from public.profiles p
  where p.id = auth.uid();

  select m.branch_id
  into v_shortcut
  from (
    values
      ('sanmateo'::text, '22222222-2222-2222-2222-222222222201'::uuid),
      ('cainta', '22222222-2222-2222-2222-222222222202'::uuid),
      ('pasig', '22222222-2222-2222-2222-222222222203'::uuid),
      ('pasi', '22222222-2222-2222-2222-222222222203'::uuid),
      ('lipa', '22222222-2222-2222-2222-222222222204'::uuid),
      ('imajicalipa', '22222222-2222-2222-2222-222222222204'::uuid),
      ('tablebr04', '22222222-2222-2222-2222-222222222204'::uuid),
      ('dasma', '22222222-2222-2222-2222-222222222205'::uuid),
      ('bacoor', '22222222-2222-2222-2222-222222222206'::uuid)
  ) as m(email_local, branch_id)
  where m.email_local = v_email;

  if v_canon is not null
    and v_shortcut is not null
    and v_canon = v_shortcut
    and exists (
      select 1
      from public.user_roles ur
      where ur.user_id = auth.uid()
        and ur.role_id in (
          'BRANCH_ADMIN', 'STAFF', 'RECEPTIONIST', 'NURSE', 'DOCTOR',
          'AESTHETICIAN', 'BRANCH_MARKETING'
        )
    )
  then
    return true;
  end if;

  return false;
end;
$$;

revoke all on function public.clinic_name_key(text) from public;
revoke all on function public.canonical_clinic_id(uuid) from public;
revoke all on function public.can_read_clinic_branch(uuid) from public;
grant execute on function public.clinic_name_key(text) to authenticated;
grant execute on function public.canonical_clinic_id(uuid) to authenticated;
grant execute on function public.can_read_clinic_branch(uuid) to authenticated;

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
    ),
    count(distinct coalesce(nullif(s.booking_ref, ''), nullif(s.invoice_number, ''), s.id::text))
      filter (
        where (timezone('Asia/Manila', s.created_at))::date between p_from and p_to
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

-- Point clinic staff at the canonical clinic when their branch is a duplicate
-- of San Mateo, Cainta, Pasig, Lipa, Dasmariñas, or Bacoor.
-- Drop extra rows that would collide on (user_id, role_id, canonical clinic).
delete from public.user_roles ur
where ur.ctid in (
  select extra.ctid
  from (
    select
      ur2.ctid,
      row_number() over (
        partition by ur2.user_id, ur2.role_id, public.canonical_clinic_id(ur2.branch_id)
        order by
          case
            when ur2.branch_id = public.canonical_clinic_id(ur2.branch_id) then 0
            else 1
          end,
          ur2.branch_id
      ) as rn
    from public.user_roles ur2
    where public.canonical_clinic_id(ur2.branch_id) is not null
      and ur2.role_id in (
        'BRANCH_ADMIN', 'STAFF', 'RECEPTIONIST', 'NURSE', 'DOCTOR',
        'AESTHETICIAN', 'BRANCH_MARKETING'
      )
  ) extra
  where extra.rn > 1
);

delete from public.user_roles ur
using public.branches b
where ur.branch_id = b.id
  and public.canonical_clinic_id(b.id) is not null
  and public.canonical_clinic_id(b.id) is distinct from b.id
  and ur.role_id in (
    'BRANCH_ADMIN', 'STAFF', 'RECEPTIONIST', 'NURSE', 'DOCTOR',
    'AESTHETICIAN', 'BRANCH_MARKETING'
  )
  and exists (
    select 1
    from public.user_roles keep
    where keep.user_id = ur.user_id
      and keep.role_id = ur.role_id
      and keep.branch_id = public.canonical_clinic_id(b.id)
  );

update public.user_roles ur
set branch_id = public.canonical_clinic_id(ur.branch_id)
where public.canonical_clinic_id(ur.branch_id) is not null
  and public.canonical_clinic_id(ur.branch_id) is distinct from ur.branch_id
  and ur.role_id in (
    'BRANCH_ADMIN', 'STAFF', 'RECEPTIONIST', 'NURSE', 'DOCTOR',
    'AESTHETICIAN', 'BRANCH_MARKETING'
  );

update public.profiles p
set preferred_branch_id = public.canonical_clinic_id(p.preferred_branch_id)
where p.preferred_branch_id is not null
  and public.canonical_clinic_id(p.preferred_branch_id) is not null
  and public.canonical_clinic_id(p.preferred_branch_id) is distinct from p.preferred_branch_id;

-- Shortcut clinic emails must be Clinic Manager on the real clinic UUID.
with clinic_shortcuts (email, branch_id) as (
  values
    ('sanmateo@imajica.com', '22222222-2222-2222-2222-222222222201'::uuid),
    ('cainta@imajica.com',   '22222222-2222-2222-2222-222222222202'::uuid),
    ('pasig@imajica.com',    '22222222-2222-2222-2222-222222222203'::uuid),
    ('pasi@imajica.com',     '22222222-2222-2222-2222-222222222203'::uuid),
    ('lipa@imajica.com',     '22222222-2222-2222-2222-222222222204'::uuid),
    ('dasma@imajica.com',    '22222222-2222-2222-2222-222222222205'::uuid),
    ('bacoor@imajica.com',   '22222222-2222-2222-2222-222222222206'::uuid),
    ('imajicalipa@gmail.com','22222222-2222-2222-2222-222222222204'::uuid),
    ('tablebr04@gmail.com',  '22222222-2222-2222-2222-222222222204'::uuid)
)
insert into public.user_roles (user_id, role_id, branch_id)
select p.id, 'BRANCH_ADMIN', m.branch_id
from public.profiles p
join clinic_shortcuts m on lower(trim(p.email)) = m.email
where exists (select 1 from public.branches b where b.id = m.branch_id)
on conflict do nothing;

with clinic_shortcuts (email, branch_id) as (
  values
    ('sanmateo@imajica.com', '22222222-2222-2222-2222-222222222201'::uuid),
    ('cainta@imajica.com',   '22222222-2222-2222-2222-222222222202'::uuid),
    ('pasig@imajica.com',    '22222222-2222-2222-2222-222222222203'::uuid),
    ('pasi@imajica.com',     '22222222-2222-2222-2222-222222222203'::uuid),
    ('lipa@imajica.com',     '22222222-2222-2222-2222-222222222204'::uuid),
    ('dasma@imajica.com',    '22222222-2222-2222-2222-222222222205'::uuid),
    ('bacoor@imajica.com',   '22222222-2222-2222-2222-222222222206'::uuid),
    ('imajicalipa@gmail.com','22222222-2222-2222-2222-222222222204'::uuid),
    ('tablebr04@gmail.com',  '22222222-2222-2222-2222-222222222204'::uuid)
)
delete from public.user_roles ur
using public.profiles p, clinic_shortcuts m
where ur.user_id = p.id
  and lower(trim(p.email)) = m.email
  and ur.role_id = 'BRANCH_ADMIN'
  and ur.branch_id is distinct from m.branch_id;

with clinic_shortcuts (email, branch_id) as (
  values
    ('sanmateo@imajica.com', '22222222-2222-2222-2222-222222222201'::uuid),
    ('cainta@imajica.com',   '22222222-2222-2222-2222-222222222202'::uuid),
    ('pasig@imajica.com',    '22222222-2222-2222-2222-222222222203'::uuid),
    ('pasi@imajica.com',     '22222222-2222-2222-2222-222222222203'::uuid),
    ('lipa@imajica.com',     '22222222-2222-2222-2222-222222222204'::uuid),
    ('dasma@imajica.com',    '22222222-2222-2222-2222-222222222205'::uuid),
    ('bacoor@imajica.com',   '22222222-2222-2222-2222-222222222206'::uuid),
    ('imajicalipa@gmail.com','22222222-2222-2222-2222-222222222204'::uuid),
    ('tablebr04@gmail.com',  '22222222-2222-2222-2222-222222222204'::uuid)
)
update public.profiles p
set preferred_branch_id = m.branch_id
from clinic_shortcuts m
where lower(trim(p.email)) = m.email
  and p.preferred_branch_id is distinct from m.branch_id;
