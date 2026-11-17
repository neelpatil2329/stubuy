begin;

alter table public.listings add column removed_at timestamptz;
alter table public.listings add constraint stu_removed_listings_are_hidden
  check (removed_at is null or hidden);
alter table public.listing_moderation_log add column action text not null default 'visibility'
  check (action in ('visibility', 'edit', 'remove'));

create function public.manage_stu_listing(listing_uuid uuid, actor uuid, operation text, changes jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  target public.listings%rowtype;
  price bigint;
begin
  select * into target from public.listings where id = listing_uuid for update;
  if not found then raise exception 'Listing unavailable' using errcode = '22023'; end if;
  if operation = 'remove' and target.removed_at is not null then return; end if;
  if target.removed_at is not null then
    raise exception 'Listing was removed' using errcode = '22023';
  end if;

  if operation = 'edit' then
    price := (changes->>'price_paise')::bigint;
    if price is distinct from target.price_paise and (target.reserved or target.sold) then
      raise exception 'Cannot change the price of a reserved or sold listing' using errcode = '22023';
    end if;
    update public.listings set title = trim(changes->>'title'),
      description = trim(changes->>'description'), college = trim(changes->>'college'),
      category = changes->>'category', price_paise = price
    where id = listing_uuid;
  elsif operation = 'remove' then
    update public.listings set hidden = true, removed_at = now() where id = listing_uuid;
    update public.listing_reports set reviewed_at = now() where listing_id = listing_uuid and reviewed_at is null;
  else
    raise exception 'Unknown listing action' using errcode = '22023';
  end if;

  insert into public.listing_moderation_log (listing_id, admin_id, hidden, action)
    values (listing_uuid, actor, operation = 'remove' or target.hidden, operation);
end;
$$;

revoke all on function public.manage_stu_listing(uuid,uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.manage_stu_listing(uuid,uuid,text,jsonb) to service_role;

commit;
