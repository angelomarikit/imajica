-- Bacoor kept a private copy of services and packages that the other clinics
-- already share. Booking and the service list then showed each name twice
-- and a new save could add another copy. Turn those private twins off.
-- A name that exists only at one clinic stays active.

update public.treatments t
set status = 'inactive',
    updated_at = now()
where coalesce(t.status, 'active') = 'active'
  and t.default_branch_id is not null
  and exists (
    select 1
    from public.treatments g
    where g.id <> t.id
      and coalesce(g.status, 'active') = 'active'
      and g.default_branch_id is null
      and coalesce(g.available_globally, false) = true
      and regexp_replace(lower(trim(g.name)), '\s+', ' ', 'g')
        = regexp_replace(lower(trim(t.name)), '\s+', ' ', 'g')
  );

update public.packages p
set status = 'inactive',
    updated_at = now()
where coalesce(p.status, 'active') = 'active'
  and p.default_branch_id is not null
  and exists (
    select 1
    from public.packages g
    where g.id <> p.id
      and coalesce(g.status, 'active') = 'active'
      and g.default_branch_id is null
      and regexp_replace(lower(trim(g.name)), '\s+', ' ', 'g')
        = regexp_replace(lower(trim(p.name)), '\s+', ' ', 'g')
  );

-- Same clinic, same name, no shared row: keep the oldest copy.
with ranked as (
  select
    id,
    row_number() over (
      partition by default_branch_id, regexp_replace(lower(trim(name)), '\s+', ' ', 'g')
      order by created_at, id
    ) as n
  from public.treatments
  where coalesce(status, 'active') = 'active'
    and default_branch_id is not null
)
update public.treatments t
set status = 'inactive',
    updated_at = now()
from ranked r
where t.id = r.id
  and r.n > 1;

with ranked as (
  select
    id,
    row_number() over (
      partition by default_branch_id, regexp_replace(lower(trim(name)), '\s+', ' ', 'g')
      order by created_at, id
    ) as n
  from public.packages
  where coalesce(status, 'active') = 'active'
    and default_branch_id is not null
)
update public.packages p
set status = 'inactive',
    updated_at = now()
from ranked r
where p.id = r.id
  and r.n > 1;
