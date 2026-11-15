begin;

alter table public.listings add column hidden boolean not null default false;
drop policy "Browse listings" on public.listings;
create policy "Browse public listings" on public.listings for select to anon using (not hidden);
create policy "Browse listings" on public.listings for select to authenticated
using (not hidden or seller_id = (select auth.uid())
  or exists (select 1 from public.orders o where o.listing_id = listings.id and o.buyer_id = (select auth.uid()))
  or exists (select 1 from public.conversations c where c.listing_id = listings.id and c.buyer_id = (select auth.uid()))
);

create function public.prevent_hidden_listing_order()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.listings where id = new.listing_id and hidden) then
    raise exception 'Listing unavailable' using errcode = '22023';
  end if;
  return new;
end;
$$;
create trigger stu_prevent_hidden_order before insert on public.orders
  for each row execute function public.prevent_hidden_listing_order();

create table public.listing_reports (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid not null references public.listings(id),
  reporter_id uuid not null references auth.users(id),
  reason text not null check (char_length(trim(reason)) between 1 and 500),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  unique (listing_id, reporter_id)
);
create table public.listing_moderation_log (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid not null references public.listings(id),
  admin_id uuid not null references auth.users(id),
  hidden boolean not null,
  created_at timestamptz not null default now()
);
alter table public.listing_reports enable row level security;
alter table public.listing_moderation_log enable row level security;
revoke all on public.listing_reports, public.listing_moderation_log, public.stu_profiles from public, anon, authenticated;
grant select on public.listing_reports, public.listing_moderation_log, public.stu_profiles to service_role;

create function public.report_stu_listing(listing_uuid uuid, report_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.has_completed_registration() then
    raise exception 'Complete registration first' using errcode = '42501';
  end if;
  if not exists (select 1 from public.listings where id = listing_uuid and not hidden and seller_id <> auth.uid()) then
    raise exception 'Listing unavailable' using errcode = '22023';
  end if;
  insert into public.listing_reports (listing_id, reporter_id, reason)
    values (listing_uuid, auth.uid(), trim(report_reason))
    on conflict (listing_id, reporter_id) do nothing;
end;
$$;

create function public.moderate_stu_listing(listing_uuid uuid, actor uuid, should_hide boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.listings set hidden = should_hide where id = listing_uuid;
  if not found then raise exception 'Listing unavailable' using errcode = '22023'; end if;
  insert into public.listing_moderation_log (listing_id, admin_id, hidden)
    values (listing_uuid, actor, should_hide);
  update public.listing_reports set reviewed_at = now() where listing_id = listing_uuid and reviewed_at is null;
end;
$$;

revoke all on function public.prevent_hidden_listing_order(), public.report_stu_listing(uuid,text),
  public.moderate_stu_listing(uuid,uuid,boolean) from public, anon, authenticated;
grant execute on function public.report_stu_listing(uuid,text) to authenticated;
grant execute on function public.moderate_stu_listing(uuid,uuid,boolean) to service_role;

commit;
