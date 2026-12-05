-- Client scheduling: read appointments via security definer + can_read_clinic_branch
-- (works when legacy appointments_select only checked user_branch_ids).

create or replace function public.fetch_clinic_appointments()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_rows jsonb;
begin
  if auth.uid() is null then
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
  where public.can_read_clinic_branch(a.branch_id);

  return v_rows;
end;
$$;

comment on function public.fetch_clinic_appointments() is
  'Calendar/table scheduling: all appointments for clinics the caller may access (Pasig/SM/Lipa/Cainta + franchises).';

grant execute on function public.fetch_clinic_appointments() to authenticated;

-- Keep table RLS aligned (idempotent).
drop policy if exists appointments_select on public.appointments;
create policy appointments_select on public.appointments
  for select to authenticated
  using (
    public.is_hq()
    or public.has_role(array['SUPER_ADMIN', 'HQ_ADMIN'])
    or public.is_people_ops()
    or public.is_operations_manager()
    or client_id in (select id from public.clients where profile_id = auth.uid())
    or (
      public.has_role(array[
        'BRANCH_ADMIN', 'RECEPTIONIST', 'DOCTOR', 'NURSE', 'STAFF', 'AESTHETICIAN', 'BRANCH_MARKETING'
      ])
      and public.can_read_clinic_branch(branch_id)
    )
    or (
      public.is_csr_marketing()
      and created_by = auth.uid()
      and branch_id in (select public.user_csr_branch_ids())
    )
  );