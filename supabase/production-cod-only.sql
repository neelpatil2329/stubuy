-- Apply only to the production Supabase project while live payments are disabled.
alter table public.orders add constraint stu_production_cod_only
  check (payment_method = 'cod');
