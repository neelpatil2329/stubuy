begin;

alter table public.orders add column received_at timestamptz;
alter table public.listings add column sold boolean not null default false;

insert into public.notifications (recipient_id, order_id)
select o.seller_id, o.id from public.orders o
where not exists (
  select 1 from public.notifications n where n.order_id = o.id and n.recipient_id = o.seller_id
);

create table public.order_receipt_emails (
  order_id uuid primary key references public.orders(id),
  recipient_email text not null,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
alter table public.order_receipt_emails enable row level security;
revoke all on public.order_receipt_emails from public, anon, authenticated;
grant select, update on public.order_receipt_emails to service_role;

create function public.confirm_order_receipt(order_uuid uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  purchased public.orders%rowtype;
begin
  if not public.has_verified_contact() then
    raise exception 'Verified account required' using errcode = '42501';
  end if;
  select * into purchased from public.orders
    where id = order_uuid and buyer_id = auth.uid() for update;
  if not found then
    raise exception 'Order unavailable' using errcode = '42501';
  end if;
  if purchased.received_at is not null then return; end if;
  if purchased.status not in ('pending', 'paid') then
    raise exception 'Order cannot be completed' using errcode = '22023';
  end if;

  update public.orders set received_at = now() where id = purchased.id;
  update public.listings set sold = true, reserved = true where id = purchased.listing_id;
  insert into public.notifications (recipient_id, order_id) values (purchased.buyer_id, purchased.id);
  insert into public.order_receipt_emails (order_id, recipient_email)
    select purchased.id, email from auth.users
    where id = purchased.buyer_id and email_confirmed_at is not null and email is not null;
end;
$$;

revoke all on function public.confirm_order_receipt(uuid) from public, anon;
grant execute on function public.confirm_order_receipt(uuid) to authenticated;

create or replace function public.chat_activity()
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'orders', coalesce((
      select jsonb_agg(jsonb_build_object('id', o.id, 'title', l.title, 'price', o.amount_paise / 100.0,
        'seller', o.seller_id, 'buyer', o.buyer_id, 'status', o.status, 'createdAt', o.created_at, 'receivedAt', o.received_at) order by o.created_at desc, o.id)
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
        'text', case when n.order_id is null then 'New message about ' when n.recipient_id = o.buyer_id then 'Receipt confirmed for ' else 'New order for ' end || l.title) order by n.id)
      from public.notifications n left join public.messages m on m.id = n.message_id
      left join public.conversations c on c.id = m.conversation_id
      left join public.orders o on o.id = n.order_id
      join public.listings l on l.id = coalesce(c.listing_id, o.listing_id)
      where n.read_at is null
    ), '[]'::jsonb)
  );
$$;

commit;
