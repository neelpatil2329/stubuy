begin;

alter table public.listings add column item_condition text
  check (item_condition in ('New', 'Like new', 'Good', 'Fair', 'For parts'));

create function public.publish_listing_with_condition(
  listing_title text, listing_description text, listing_college text, listing_category text,
  listing_price bigint, photo_paths text[], listing_condition text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  listing_id uuid;
begin
  if listing_condition is null or listing_condition not in ('New', 'Like new', 'Good', 'Fair', 'For parts') then
    raise exception 'Choose an item condition' using errcode = '22023';
  end if;
  listing_id := public.publish_listing(listing_title, listing_description, listing_college,
    listing_category, listing_price, photo_paths);
  update public.listings set item_condition = listing_condition
  where id = listing_id and seller_id = auth.uid();
  return listing_id;
end;
$$;

revoke all on function public.publish_listing_with_condition(text,text,text,text,bigint,text[],text)
  from public, anon, authenticated;
grant execute on function public.publish_listing_with_condition(text,text,text,text,bigint,text[],text)
  to authenticated;

commit;
