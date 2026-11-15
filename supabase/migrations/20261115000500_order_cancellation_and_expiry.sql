begin;

create extension if not exists pg_cron;
alter table public.orders add column close_reason text
  check (close_reason in ('seller_declined', 'buyer_cancelled', 'expired'));

create function public.close_unpaid_order(order_uuid uuid, reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  target public.orders%rowtype;
begin
  if not public.has_completed_registration() then
    raise exception 'Complete registration first' using errcode = '42501';
  end if;
  select * into target from public.orders
    where id = order_uuid and (
      (reason = 'seller_declined' and seller_id = auth.uid()) or
      (reason = 'buyer_cancelled' and buyer_id = auth.uid())
    ) for update;
  if not found then
    raise exception 'Order unavailable' using errcode = '42501';
  end if;
  if target.status = 'cancelled' and target.close_reason = reason then return; end if;
  if target.status <> 'pending' or target.received_at is not null
    or (reason = 'seller_declined' and target.accepted_at is not null) then
    raise exception 'This order can no longer be closed' using errcode = '22023';
  end if;

  update public.orders set status = 'cancelled', close_reason = reason where id = target.id;
  update public.listings set reserved = false where id = target.listing_id and not sold;
  update public.notifications set read_at = now() where order_id = target.id and read_at is null;
end;
$$;

create function public.expire_unaccepted_orders()
returns void language sql set search_path = '' as $$
  with expired as (
    update public.orders set status = 'cancelled', close_reason = 'expired'
    where status = 'pending' and accepted_at is null and received_at is null
      and created_at + interval '24 hours' <= now()
    returning id, listing_id
  ), released as (
    update public.listings l set reserved = false from expired e
    where l.id = e.listing_id and not l.sold
  )
  update public.notifications n set read_at = now() from expired e
  where n.order_id = e.id and n.read_at is null;
$$;

revoke all on function public.close_unpaid_order(uuid,text), public.expire_unaccepted_orders() from public, anon, authenticated;
grant execute on function public.close_unpaid_order(uuid,text) to authenticated;

select cron.schedule('stubuy-expire-unaccepted-orders', '* * * * *',
  'select public.expire_unaccepted_orders()');

create or replace function public.accept_cloud_order(order_uuid uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  accepted public.orders%rowtype;
begin
  if not public.has_completed_registration() then
    raise exception 'Complete registration first' using errcode = '42501';
  end if;
  select * into accepted from public.orders
    where id = order_uuid and seller_id = auth.uid() for update;
  if not found then
    raise exception 'Order unavailable' using errcode = '42501';
  end if;
  if accepted.accepted_at is not null or accepted.received_at is not null then return; end if;
  if accepted.status not in ('pending', 'paid') or (accepted.status = 'pending' and accepted.created_at + interval '24 hours' <= now()) then
    raise exception 'Order cannot be accepted' using errcode = '22023';
  end if;
  update public.orders set accepted_at = now() where id = accepted.id;
  insert into public.notifications (recipient_id, order_id, order_accepted)
    values (accepted.buyer_id, accepted.id, true);
  insert into public.order_receipt_emails (order_id, recipient_email, event)
    select accepted.id, email, 'seller_accepted' from auth.users
    where id = accepted.buyer_id and email_confirmed_at is not null and email is not null;
end;
$$;

create or replace function public.chat_activity()
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'orders', coalesce((
      select jsonb_agg(jsonb_build_object('id', o.id, 'title', l.title, 'price', o.amount_paise / 100.0,
        'seller', o.seller_id, 'buyer', o.buyer_id, 'status', o.status, 'createdAt', o.created_at, 'receivedAt', o.received_at, 'acceptedAt', o.accepted_at, 'closeReason', o.close_reason, 'expiresAt', case when o.status = 'pending' and o.accepted_at is null then o.created_at + interval '24 hours' end, 'buyerName', public.order_buyer_name(o.id)) order by o.created_at desc, o.id)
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
