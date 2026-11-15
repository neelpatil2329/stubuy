begin;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('listing-photos', 'listing-photos', true, 2000000, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;

create function public.has_verified_contact() returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from auth.users where id = auth.uid()
    and (email_confirmed_at is not null or phone_confirmed_at is not null));
$$;
revoke all on function public.has_verified_contact() from public, anon;
grant execute on function public.has_verified_contact() to authenticated;

create policy "Verified sellers upload their own photos" on storage.objects
for insert to authenticated with check (
  bucket_id = 'listing-photos'
  and (storage.foldername(name))[1] = (select auth.uid())::text
  and (select public.has_verified_contact())
);

create policy "Sellers read their own photo metadata" on storage.objects
for select to authenticated using (
  bucket_id = 'listing-photos' and (storage.foldername(name))[1] = (select auth.uid())::text
);

create policy "Sellers clean up unused photos" on storage.objects
for delete to authenticated using (
  bucket_id = 'listing-photos' and (storage.foldername(name))[1] = (select auth.uid())::text
  and not exists (select 1 from public.listing_photos where object_path = name)
);

create function public.publish_listing(
  listing_title text, listing_description text, listing_college text,
  listing_category text, listing_price bigint, photo_paths text[]
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  seller uuid := auth.uid();
  listing uuid;
begin
  if seller is null or not exists (select 1 from auth.users where id = seller
    and (email_confirmed_at is not null or phone_confirmed_at is not null)) then
    raise exception 'Verify your account before posting' using errcode = '42501';
  end if;
  if coalesce(cardinality(photo_paths), 0) not between 1 and 4
    or exists (select 1 from unnest(photo_paths) as photo(path)
      where path is null or split_part(path, '/', 1) <> seller::text
        or not exists (select 1 from storage.objects
          where bucket_id = 'listing-photos' and name = photo.path)) then
    raise exception 'Invalid listing photos' using errcode = '22023';
  end if;
  insert into public.listings (seller_id, title, description, college, category, price_paise)
    values (seller, listing_title, listing_description, listing_college, listing_category, listing_price)
    returning id into listing;
  insert into public.listing_photos (listing_id, position, object_path)
    select listing, position, path from unnest(photo_paths) with ordinality as photo(path, position);
  return listing;
end;
$$;

revoke all on function public.publish_listing(text,text,text,text,bigint,text[]) from public, anon;
grant execute on function public.publish_listing(text,text,text,text,bigint,text[]) to authenticated;
commit;
