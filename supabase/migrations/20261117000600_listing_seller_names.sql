begin;

-- PostgREST computed field. Re-read the listing so callers cannot supply a
-- fabricated seller ID or visibility flag and read a private profile.
create function public.listing_seller_name(listing public.listings)
returns text language sql stable security definer set search_path = '' as $$
  select p.display_name
  from public.listings l
  join public.stu_profiles p on p.user_id = l.seller_id
  where l.id = listing.id and l.removed_at is null
    and (not l.hidden or l.seller_id = auth.uid());
$$;

revoke all on function public.listing_seller_name(public.listings) from public, anon, authenticated;
grant execute on function public.listing_seller_name(public.listings) to anon, authenticated;

commit;
