-- Fix Postgres 25006: cannot execute INSERT in a read-only transaction.
-- branch_cash_on_hand_state / ledger were STABLE but call refresh_cash_till_days (INSERT/UPDATE).

alter function public.refresh_cash_till_days(uuid, date, date) volatile;
alter function public.branch_cash_on_hand_state(uuid, date) volatile;
alter function public.branch_cash_on_hand_ledger(uuid, date) volatile;