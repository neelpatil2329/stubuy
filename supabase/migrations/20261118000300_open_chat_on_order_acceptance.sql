begin;

create function public.accept_cloud_order_with_chat(order_uuid uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  accepted public.orders%rowtype;
  conversation uuid;
begin
  perform public.accept_cloud_order(order_uuid);

  select * into accepted from public.orders
  where id = order_uuid and seller_id = auth.uid() and accepted_at is not null;
  if not found then
    raise exception 'Order unavailable' using errcode = '42501';
  end if;

  insert into public.conversations (listing_id, buyer_id, seller_id)
  values (accepted.listing_id, accepted.buyer_id, accepted.seller_id)
  on conflict (listing_id, buyer_id) do nothing
  returning id into conversation;

  if conversation is null then
    select id into strict conversation from public.conversations
    where listing_id = accepted.listing_id and buyer_id = accepted.buyer_id
      and seller_id = accepted.seller_id;
  end if;
  return conversation;
end;
$$;

revoke all on function public.accept_cloud_order_with_chat(uuid) from public, anon, authenticated;
grant execute on function public.accept_cloud_order_with_chat(uuid) to authenticated;

commit;
