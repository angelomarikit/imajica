-- Shared client tracking tag (Marketing + Clinic): New / Old / New Client - Walk In
-- Pipeline is_new uses manual tag when set, else is_new_client_booking.

alter table public.appointments
  add column if not exists client_tracking_tag text,
  add column if not exists client_tracking_tag_updated_at timestamptz,
  add column if not exists client_tracking_tag_updated_by uuid references public.profiles (id),
  add column if not exists client_tracking_tag_team text;

comment on column public.appointments.client_tracking_tag is
  'Team tracking: New | Old | New Client - Walk In (shared; marketing or clinic may set).';

alter table public.appointments
  drop constraint if exists appointments_client_tracking_tag_check;
alter table public.appointments
  add constraint appointments_client_tracking_tag_check
  check (
    client_tracking_tag is null
    or client_tracking_tag in ('New', 'Old', 'New Client - Walk In')
  );

alter table public.appointments
  drop constraint if exists appointments_client_tracking_tag_team_check;
alter table public.appointments
  add constraint appointments_client_tracking_tag_team_check
  check (
    (
      client_tracking_tag is null
      and client_tracking_tag_team is null
      and client_tracking_tag_updated_at is null
      and client_tracking_tag_updated_by is null
    )
    or (
      client_tracking_tag is not null
      and client_tracking_tag_team in ('marketing', 'clinic')
    )
  );

create or replace function public.normalize_client_tracking_tag(p_tag text)
returns text
language plpgsql
immutable
as $$
declare
  v text := trim(coalesce(p_tag, ''));
begin
  if v = '' then
    return null;
  end if;
  if v in ('New', 'Old', 'New Client - Walk In') then
    return v;
  end if;
  raise exception 'invalid client_tracking_tag: %', p_tag;
end;
$$;

create or replace function public.client_tracking_tag_team_for_auth(p_branch_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;
  if public.is_hq()
    or public.has_role(array['SUPER_ADMIN', 'HQ_ADMIN'])
    or public.is_marketing()
    or public.is_branch_marketing()
    or public.is_csr_marketing() then
    return 'marketing';
  end if;
  if public.can_read_clinic_branch(p_branch_id) then
    return 'clinic';
  end if;
  raise exception 'not authorized to set client tracking tag';
end;
$$;

create or replace function public.appointment_pipeline_is_new(a public.appointments)
returns boolean
language sql
stable
as $$
  select case
    when a.client_tracking_tag = 'Old' then false
    when a.client_tracking_tag in ('New', 'New Client - Walk In') then true
    else coalesce(a.is_new_client_booking, true)
  end;
$$;

create or replace function public.trg_appointments_client_tracking_tag()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tag text;
begin
  if new.client_tracking_tag is null or trim(new.client_tracking_tag) = '' then
    new.client_tracking_tag := null;
    new.client_tracking_tag_team := null;
    new.client_tracking_tag_updated_at := null;
    new.client_tracking_tag_updated_by := null;
    return new;
  end if;

  v_tag := public.normalize_client_tracking_tag(new.client_tracking_tag);
  new.client_tracking_tag := v_tag;

  if tg_op = 'UPDATE' and new.client_tracking_tag is not distinct from old.client_tracking_tag then
    return new;
  end if;

  new.client_tracking_tag_updated_at := now();
  new.client_tracking_tag_updated_by := auth.uid();
  if new.client_tracking_tag_team is null then
    new.client_tracking_tag_team := public.client_tracking_tag_team_for_auth(new.branch_id);
  elsif new.client_tracking_tag_team not in ('marketing', 'clinic') then
    raise exception 'invalid client_tracking_tag_team';
  end if;

  return new;
end;
$$;

drop trigger if exists appointments_client_tracking_tag on public.appointments;
create trigger appointments_client_tracking_tag
  before insert or update of client_tracking_tag, client_tracking_tag_team
  on public.appointments
  for each row
  execute function public.trg_appointments_client_tracking_tag();

-- ---------------------------------------------------------------------------
-- Set tag on existing appointment
-- ---------------------------------------------------------------------------

create or replace function public.set_appointment_client_tracking_tag(
  p_appointment_id uuid,
  p_tag text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_branch_id uuid;
  v_tag text;
  v_team text;
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;
  if p_appointment_id is null then
    raise exception 'appointment_id required';
  end if;

  v_tag := public.normalize_client_tracking_tag(p_tag);

  select a.branch_id into v_branch_id
  from public.appointments a
  where a.id = p_appointment_id;

  if v_branch_id is null then
    raise exception 'appointment not found';
  end if;

  v_team := public.client_tracking_tag_team_for_auth(v_branch_id);

  update public.appointments a
  set
    client_tracking_tag = v_tag,
    client_tracking_tag_team = v_team,
    client_tracking_tag_updated_at = now(),
    client_tracking_tag_updated_by = auth.uid()
  where a.id = p_appointment_id;
end;
$$;

revoke all on function public.set_appointment_client_tracking_tag(uuid, text) from public;
grant execute on function public.set_appointment_client_tracking_tag(uuid, text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- marketing_booking_pipeline (manual tag + fallback)
-- ---------------------------------------------------------------------------

drop function if exists public.marketing_booking_pipeline(date, date, uuid);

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
  is_new boolean,
  client_tracking_tag text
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
    public.appointment_pipeline_is_new(a),
    a.client_tracking_tag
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
  'Bookings in range; is_new uses client_tracking_tag when set else is_new_client_booking.';

revoke all on function public.marketing_booking_pipeline(date, date, uuid) from public;
grant execute on function public.marketing_booking_pipeline(date, date, uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- CSR booking RPCs — optional tracking tag on create
-- ---------------------------------------------------------------------------

drop function if exists public.csr_create_booking(
  uuid, uuid, uuid, timestamptz, timestamptz, uuid, text, text, text, text
);

create or replace function public.csr_create_booking(
  p_branch_id uuid,
  p_client_id uuid,
  p_treatment_id uuid,
  p_start_at timestamptz,
  p_end_at timestamptz,
  p_staff_id uuid default null,
  p_marketing_source text default null,
  p_marketing_campaign text default null,
  p_booking_notes text default null,
  p_treatment_name text default null,
  p_client_tracking_tag text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid := gen_random_uuid();
  v_duration int;
  v_overlap boolean;
  v_tag text;
  v_allowed_sources text[] := array[
    'Facebook Ads', 'Facebook Groups', 'Instagram', 'TikTok',
    'Website', 'Referral', 'Other'
  ];
begin
  if not public.is_csr_marketing()
     and not public.is_hq()
     and not public.has_role(array['SUPER_ADMIN', 'HQ_ADMIN']) then
    raise exception 'not authorized';
  end if;

  if public.is_csr_marketing()
     and p_branch_id not in (select public.user_csr_branch_ids()) then
    raise exception 'branch not assigned to CSR';
  end if;

  if p_client_id is null or p_start_at is null or p_end_at is null or p_end_at <= p_start_at then
    raise exception 'invalid booking payload';
  end if;

  if not exists (select 1 from public.clients c where c.id = p_client_id) then
    raise exception 'client not found';
  end if;

  if p_marketing_source is not null
     and p_marketing_source <> ''
     and p_marketing_source <> all (v_allowed_sources) then
    raise exception 'invalid marketing_source';
  end if;

  v_tag := case
    when p_client_tracking_tag is null or trim(p_client_tracking_tag) = '' then null
    else public.normalize_client_tracking_tag(p_client_tracking_tag)
  end;

  v_duration := greatest(5, round(extract(epoch from (p_end_at - p_start_at)) / 60.0)::int);

  if p_staff_id is not null then
    select exists (
      select 1
      from public.appointments a
      where a.staff_id = p_staff_id
        and a.status not in ('cancelled', 'no_show', 'rescheduled')
        and tstzrange(a.start_at, a.end_at, '[)') && tstzrange(p_start_at, p_end_at, '[)')
    ) into v_overlap;
    if v_overlap then
      raise exception 'overlapping appointment for provider';
    end if;
  end if;

  insert into public.appointments (
    id, client_id, branch_id, treatment_id, staff_id,
    start_at, end_at, duration_minutes, status,
    treatment_name, marketing_source, marketing_campaign, booking_notes,
    lead_source, campaign_promo, notes,
    client_tracking_tag, client_tracking_tag_team,
    created_by, updated_by, booking_date
  ) values (
    v_id, p_client_id, p_branch_id, p_treatment_id, p_staff_id,
    p_start_at, p_end_at, v_duration, 'pending',
    p_treatment_name, nullif(trim(coalesce(p_marketing_source, '')), ''),
    nullif(trim(coalesce(p_marketing_campaign, '')), ''),
    nullif(trim(coalesce(p_booking_notes, '')), ''),
    nullif(trim(coalesce(p_marketing_source, '')), ''),
    nullif(trim(coalesce(p_marketing_campaign, '')), ''),
    nullif(trim(coalesce(p_booking_notes, '')), ''),
    v_tag,
    case when v_tag is not null then 'marketing' else null end,
    auth.uid(), auth.uid(), (p_start_at at time zone 'Asia/Manila')::date
  );

  return v_id;
end;
$$;

revoke all on function public.csr_create_booking(
  uuid, uuid, uuid, timestamptz, timestamptz, uuid, text, text, text, text, text
) from public;
grant execute on function public.csr_create_booking(
  uuid, uuid, uuid, timestamptz, timestamptz, uuid, text, text, text, text, text
) to authenticated, service_role;

drop function if exists public.csr_create_intake_booking(
  text, text, uuid, timestamptz, text, text, text, text, int, text, text
);

create or replace function public.csr_create_intake_booking(
  p_full_name text,
  p_phone text,
  p_branch_id uuid,
  p_start_at timestamptz,
  p_address text default null,
  p_email text default null,
  p_skin_concern text default null,
  p_preferred_procedure text default null,
  p_duration_minutes int default 60,
  p_marketing_source text default 'Other',
  p_marketing_campaign text default null,
  p_client_tracking_tag text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_client_id uuid;
  v_appt_id uuid := gen_random_uuid();
  v_treatment_id uuid;
  v_treatment_name text;
  v_duration int;
  v_end timestamptz;
  v_notes text;
  v_source text := coalesce(nullif(trim(p_marketing_source), ''), 'Other');
  v_tag text;
  v_allowed_sources text[] := array[
    'Facebook Ads', 'Facebook Groups', 'Instagram', 'TikTok',
    'Website', 'Referral', 'Other'
  ];
begin
  if not public.is_csr_marketing()
     and not public.is_hq()
     and not public.has_role(array['SUPER_ADMIN', 'HQ_ADMIN']) then
    raise exception 'not authorized';
  end if;

  if public.is_csr_marketing()
     and p_branch_id not in (select public.user_csr_branch_ids()) then
    raise exception 'branch not assigned to CSR';
  end if;

  if p_start_at is null then
    raise exception 'time is required';
  end if;

  if v_source <> all (v_allowed_sources) then
    raise exception 'invalid marketing_source';
  end if;

  v_tag := case
    when p_client_tracking_tag is null or trim(p_client_tracking_tag) = '' then null
    else public.normalize_client_tracking_tag(p_client_tracking_tag)
  end;

  v_client_id := public.csr_register_limited_client(
    p_full_name,
    p_phone,
    p_branch_id,
    v_source,
    p_email,
    p_address,
    p_skin_concern
  );

  v_treatment_name := nullif(trim(coalesce(p_preferred_procedure, '')), '');
  if v_treatment_name is not null then
    select t.id into v_treatment_id
    from public.treatments t
    where t.status = 'active'
      and lower(trim(t.name)) = lower(v_treatment_name)
      and (t.default_branch_id is null or t.default_branch_id = p_branch_id)
    order by t.name
    limit 1;

    if v_treatment_id is null then
      select t.id, t.name into v_treatment_id, v_treatment_name
      from public.treatments t
      where t.status = 'active'
        and lower(t.name) like '%' || lower(v_treatment_name) || '%'
        and (t.default_branch_id is null or t.default_branch_id = p_branch_id)
      order by length(t.name)
      limit 1;
    end if;
  end if;

  if v_treatment_id is not null then
    select coalesce(t.duration_minutes, greatest(15, coalesce(p_duration_minutes, 60)))
    into v_duration
    from public.treatments t
    where t.id = v_treatment_id;
    select t.name into v_treatment_name from public.treatments t where t.id = v_treatment_id;
  else
    v_duration := greatest(15, coalesce(p_duration_minutes, 60));
  end if;

  v_end := p_start_at + make_interval(mins => v_duration);

  v_notes := nullif(
    trim(
      concat_ws(
        E'\n',
        case when nullif(trim(coalesce(p_skin_concern, '')), '') is not null
          then 'Skin/Body Concern: ' || trim(p_skin_concern) end,
        case when v_treatment_name is not null
          then 'Preferred Procedure: ' || v_treatment_name end
      )
    ),
    ''
  );

  insert into public.appointments (
    id, client_id, branch_id, treatment_id, staff_id,
    start_at, end_at, duration_minutes, status,
    treatment_name, marketing_source, marketing_campaign, booking_notes,
    lead_source, campaign_promo, notes, client_phone,
    client_tracking_tag, client_tracking_tag_team,
    created_by, updated_by, booking_date
  ) values (
    v_appt_id, v_client_id, p_branch_id, v_treatment_id, null,
    p_start_at, v_end, v_duration, 'pending',
    v_treatment_name, v_source,
    nullif(trim(coalesce(p_marketing_campaign, '')), ''),
    v_notes,
    v_source,
    nullif(trim(coalesce(p_marketing_campaign, '')), ''),
    v_notes,
    p_phone,
    v_tag,
    case when v_tag is not null then 'marketing' else null end,
    auth.uid(), auth.uid(), (p_start_at at time zone 'Asia/Manila')::date
  );

  return v_appt_id;
end;
$$;

revoke all on function public.csr_create_intake_booking(
  text, text, uuid, timestamptz, text, text, text, text, int, text, text, text
) from public;
grant execute on function public.csr_create_intake_booking(
  text, text, uuid, timestamptz, text, text, text, text, int, text, text, text
) to authenticated, service_role;