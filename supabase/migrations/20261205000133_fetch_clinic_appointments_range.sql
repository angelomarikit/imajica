-- Bounded scheduling fetch: date range uses appointments_branch_start_idx.

drop function if exists public.fetch_clinic_appointments();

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
    and public.can_read_clinic_branch(a.branch_id);

  return v_rows;
end;
$$;

comment on function public.fetch_clinic_appointments(timestamptz, timestamptz) is
  'Calendar scheduling for [p_from, p_to); defaults ≈ prior month through +2 months Manila.';

grant execute on function public.fetch_clinic_appointments(timestamptz, timestamptz) to authenticated;