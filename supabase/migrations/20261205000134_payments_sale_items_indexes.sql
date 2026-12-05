-- Speed batched PostgREST loads: payments/sale_items by sale_id (57014 under RLS).

create index if not exists payments_sale_id_idx on public.payments (sale_id);

create index if not exists sale_items_sale_id_idx on public.sale_items (sale_id);