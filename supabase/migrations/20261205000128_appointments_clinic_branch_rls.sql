-- Client scheduling: clinic staff must read appointments on their clinic branch
-- (canonical UUID + shortcut logins), same as sales dashboard (can_read_clinic_branch).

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

drop policy if exists appointments_write on public.appointments;
create policy appointments_write on public.appointments
  for all to authenticated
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
  )
  with check (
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
      and branch_id in (select public.user_csr_branch_ids())
      and coalesce(created_by, auth.uid()) = auth.uid()
    )
  );

comment on policy appointments_select on public.appointments is
  'Clinic staff: can_read_clinic_branch (Pasig/SM/Lipa/Cainta shortcut + canonical id). CSR: own rows only.';