begin;

alter table public.listings add column reserved boolean not null default false;
update public.listings l set reserved = true where exists (
  select 1 from public.orders o where o.listing_id = l.id and o.status in ('pending', 'paid')
);

create function public.place_cloud_order(listing_ids uuid[])
returns void language plpgsql security definer set search_path = '' as $$
declare
  buyer uuid := auth.uid();
  selected public.listings%rowtype;
  order_id uuid;
  item_count integer := 0;
begin
  if not public.has_verified_contact() then
    raise exception 'Verified account required' using errcode = '42501';
  end if;
  if coalesce(cardinality(listing_ids), 0) not between 1 and 100 then
    raise exception 'Choose between 1 and 100 listings' using errcode = '22023';
  end if;

  for selected in
    select l.* from public.listings l where l.id = any(listing_ids) order by l.id for update
  loop
    item_count := item_count + 1;
    if selected.seller_id = buyer or selected.reserved then
      raise exception 'A listing is unavailable or belongs to you' using errcode = '23505';
    end if;
    insert into public.orders (listing_id, buyer_id, seller_id, amount_paise, status)
      values (selected.id, buyer, selected.seller_id, selected.price_paise, 'pending')
      returning id into order_id;
    update public.listings set reserved = true where id = selected.id;
    insert into public.notifications (recipient_id, order_id) values (selected.seller_id, order_id);
  end loop;

  if item_count <> cardinality(listing_ids) then
    raise exception 'Invalid or duplicate listings' using errcode = '22023';
  end if;
end;
$$;

revoke all on function public.place_cloud_order(uuid[]) from public, anon;
grant execute on function public.place_cloud_order(uuid[]) to authenticated;

create or replace function public.read_chat_notification(notification bigint)
returns void language sql security definer set search_path = '' as $$
  update public.notifications set read_at = now()
    where id = notification and recipient_id = auth.uid() and read_at is null
    and public.has_verified_contact();
$$;

create or replace function public.chat_activity()
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'orders', coalesce((
      select jsonb_agg(jsonb_build_object('id', o.id, 'title', l.title, 'price', o.amount_paise / 100.0,
        'seller', o.seller_id, 'status', o.status) order by o.created_at desc, o.id)
      from public.orders o join public.listings l on l.id = o.listing_id
    ), '[]'::jsonb),
    'chats', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', c.id, 'title', l.title, 'messages', coalesce((
          select jsonb_agg(jsonb_build_object('from', 'cloud-user-' || m.sender_id::text, 'text', m.body) order by m.id)
          from public.messages m where m.conversation_id = c.id
        ), '[]'::jsonb)
      ) order by c.id)
      from public.conversations c join public.listings l on l.id = c.listing_id
    ), '[]'::jsonb),
    'alerts', coalesce((
      select jsonb_agg(jsonb_build_object('id', n.id, 'target', coalesce(c.id, o.id), 'kind', case when n.order_id is null then 'message' else 'order' end,
        'text', case when n.order_id is null then 'New message about ' else 'New order for ' end || l.title) order by n.id)
      from public.notifications n left join public.messages m on m.id = n.message_id
      left join public.conversations c on c.id = m.conversation_id
      left join public.orders o on o.id = n.order_id
      join public.listings l on l.id = coalesce(c.listing_id, o.listing_id)
      where n.read_at is null
    ), '[]'::jsonb)
  );
$$;

commit;
