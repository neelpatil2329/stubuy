begin;

alter table public.orders add column payment_method text not null default 'razorpay'
  check (payment_method in ('razorpay', 'cod'));
drop function public.place_cloud_order(uuid[]);

create function public.place_cloud_order(listing_ids uuid[], method text default 'razorpay')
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
  if method is null or method not in ('razorpay', 'cod') then
    raise exception 'Choose a payment method' using errcode = '22023';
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
    insert into public.orders (listing_id, buyer_id, seller_id, amount_paise, status, payment_method)
      values (selected.id, buyer, selected.seller_id, selected.price_paise, 'pending', method)
      returning id into order_id;
    update public.listings set reserved = true where id = selected.id;
    insert into public.notifications (recipient_id, order_id) values (selected.seller_id, order_id);
  end loop;

  if item_count <> cardinality(listing_ids) then
    raise exception 'Invalid or duplicate listings' using errcode = '22023';
  end if;
end;
$$;

revoke all on function public.place_cloud_order(uuid[],text) from public, anon;
grant execute on function public.place_cloud_order(uuid[],text) to authenticated;

create or replace function public.start_test_payment(order_uuid uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  target public.orders%rowtype;
begin
  if not public.has_completed_registration() then
    raise exception 'Complete registration first' using errcode = '42501';
  end if;
  select * into target from public.orders
    where id = order_uuid and buyer_id = auth.uid() for update;
  if not found then
    raise exception 'Order unavailable' using errcode = '42501';
  end if;
  if target.payment_method <> 'razorpay' then
    raise exception 'This order uses cash on delivery' using errcode = '22023';
  end if;
  if target.status = 'paid' then return jsonb_build_object('paid', true); end if;
  if target.status <> 'pending' or target.accepted_at is null or target.received_at is not null or target.amount_paise < 100 then
    raise exception 'Order is ineligible for checkout' using errcode = '22023';
  end if;
  if target.payment_started_at is null then
    update public.orders set payment_started_at = now() where id = target.id;
  end if;
  return jsonb_build_object('amount', target.amount_paise);
end;
$$;

create or replace function public.record_test_payment(order_uuid uuid, payment_reference text, amount bigint)
returns void language plpgsql security definer set search_path = '' as $$
declare
  target public.orders%rowtype;
begin
  select * into target from public.orders where id = order_uuid for update;
  if not found or target.payment_method <> 'razorpay' or target.amount_paise <> amount then
    raise exception 'Payment amount or order mismatch' using errcode = '22023';
  end if;
  if target.status = 'paid' and target.razorpay_payment_id = payment_reference then return; end if;
  if target.status <> 'pending' or target.accepted_at is null or target.received_at is not null or target.payment_started_at is null then
    raise exception 'Order is ineligible for payment' using errcode = '22023';
  end if;
  update public.orders set status = 'paid', razorpay_payment_id = payment_reference where id = target.id;
end;
$$;

create or replace function public.confirm_order_receipt(order_uuid uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  purchased public.orders%rowtype;
begin
  if not public.has_completed_registration() then
    raise exception 'Verified account required' using errcode = '42501';
  end if;
  select * into purchased from public.orders
    where id = order_uuid and buyer_id = auth.uid() for update;
  if not found then
    raise exception 'Order unavailable' using errcode = '42501';
  end if;
  if purchased.received_at is not null then return; end if;
  if purchased.accepted_at is null then
    raise exception 'The seller must accept first' using errcode = '22023';
  end if;
  if purchased.status not in ('pending', 'paid') then
    raise exception 'Order cannot be completed' using errcode = '22023';
  end if;

  if purchased.payment_method = 'razorpay' and purchased.amount_paise > 0 and purchased.status <> 'paid' then
    raise exception 'Payment must be confirmed first' using errcode = '22023';
  end if;

  update public.orders set received_at = now() where id = purchased.id;
  update public.listings set sold = true, reserved = true where id = purchased.listing_id;
  insert into public.notifications (recipient_id, order_id) values (purchased.buyer_id, purchased.id);
  insert into public.order_receipt_emails (order_id, recipient_email)
    select purchased.id, email from auth.users
    where id = purchased.buyer_id and email_confirmed_at is not null and email is not null;
end;
$$;

create or replace function public.chat_activity()
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'orders', coalesce((
      select jsonb_agg(jsonb_build_object('id', o.id, 'title', l.title, 'price', o.amount_paise / 100.0,
        'seller', o.seller_id, 'buyer', o.buyer_id, 'status', o.status, 'createdAt', o.created_at, 'receivedAt', o.received_at, 'acceptedAt', o.accepted_at, 'paymentMethod', o.payment_method, 'paymentStarted', o.payment_started_at is not null, 'closeReason', o.close_reason, 'expiresAt', case when o.status = 'pending' and o.accepted_at is null then o.created_at + interval '24 hours' end, 'buyerName', public.order_buyer_name(o.id)) order by o.created_at desc, o.id)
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
        'text', case when n.order_id is null then 'New message about ' when n.order_accepted then 'Seller accepted your order for ' when n.recipient_id = o.buyer_id then 'Receipt confirmed for ' else 'New order for ' end || l.title) order by n.id)
      from public.notifications n left join public.messages m on m.id = n.message_id
      left join public.conversations c on c.id = m.conversation_id
      left join public.orders o on o.id = n.order_id
      join public.listings l on l.id = coalesce(c.listing_id, o.listing_id)
      where n.read_at is null
    ), '[]'::jsonb)
  );
$$;

commit;
