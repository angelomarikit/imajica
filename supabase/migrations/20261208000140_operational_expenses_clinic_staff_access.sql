-- Pasig/clinic staff must read and log branch expenses (Daily Expense card + COH).
-- OM migration 20261018000092 limited read/write to BRANCH_ADMIN only.

drop policy if exists operational_expenses_read on public.operational_expenses;
create policy operational_expenses_read on public.operational_expenses
  for select to authenticated
  using (
    public.can_access_operations_admin()
    or public.has_role(array['SUPER_ADMIN', 'HQ_ADMIN', 'OPERATIONS_MANAGER'])
    or (
      scope = 'ops'
      and (
        public.can_access_operations_admin()
        or public.has_role(array['SUPER_ADMIN', 'HQ_ADMIN', 'OPERATIONS_MANAGER'])
      )
    )
    or (
      scope = 'branch'
      and branch_id is not null
      and public.can_read_clinic_branch(branch_id)
      and public.has_role(array[
        'BRANCH_ADMIN',
        'STAFF',
        'RECEPTIONIST',
        'BRANCH_MARKETING',
        'CSR_MARKETING'
      ])
    )
  );

drop policy if exists operational_expenses_write on public.operational_expenses;
create policy operational_expenses_write on public.operational_expenses
  for all to authenticated
  using (
    public.can_access_operations_admin()
    or public.has_role(array['SUPER_ADMIN', 'HQ_ADMIN', 'OPERATIONS_MANAGER', 'BRANCH_ADMIN'])
    or (
      scope = 'branch'
      and branch_id is not null
      and public.can_read_clinic_branch(branch_id)
      and public.has_role(array['STAFF', 'RECEPTIONIST'])
    )
  )
  with check (
    public.can_access_operations_admin()
    or public.has_role(array['SUPER_ADMIN', 'HQ_ADMIN', 'OPERATIONS_MANAGER', 'BRANCH_ADMIN'])
    or (
      scope = 'branch'
      and branch_id is not null
      and public.can_read_clinic_branch(branch_id)
      and public.has_role(array['STAFF', 'RECEPTIONIST'])
    )
  );