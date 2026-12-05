-- Faster clinic handoff badge (count / inbox) — avoids scanning full marketing_leads.

create index if not exists marketing_leads_handoff_sent_branch_idx
  on public.marketing_leads (branch_id)
  where handoff_status = 'sent';