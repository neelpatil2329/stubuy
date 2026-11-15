begin;

create table public.seller_test_payouts (
  order_id uuid primary key references public.orders(id),
  seller_id uuid not null references auth.users(id),
  amount_paise bigint not null check (amount_paise > 0),
  status text not null default 'pending' check (status in ('pending', 'simulated_settled')),
  created_at timestamptz not null default now(),
  settled_at timestamptz
);
alter table public.seller_test_payouts enable row level security;
revoke all on public.seller_test_payouts from public, anon, authenticated;
grant select on public.seller_test_payouts to authenticated, service_role;
create policy "Sellers see their own test payouts" on public.seller_test_payouts
  for select to authenticated using (seller_id = (select auth.uid()));

create function public.queue_seller_test_payout()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.received_at is null and new.received_at is not null
    and new.status = 'paid' and new.payment_method = 'razorpay'
    and new.razorpay_payment_id is not null and new.amount_paise > 0
    and (new.refund_status is null or new.refund_status = 'failed') then
    insert into public.seller_test_payouts (order_id, seller_id, amount_paise)
      values (new.id, new.seller_id, new.amount_paise)
      on conflict (order_id) do nothing;
  end if;
  return new;
end;
$$;
create trigger stu_queue_seller_test_payout after update of received_at on public.orders
  for each row execute function public.queue_seller_test_payout();

create function public.simulate_seller_payout(order_uuid uuid, seller_uuid uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.seller_test_payouts set status = 'simulated_settled', settled_at = now()
    where order_id = order_uuid and seller_id = seller_uuid and status = 'pending';
  if not found and not exists (
    select 1 from public.seller_test_payouts
    where order_id = order_uuid and seller_id = seller_uuid and status = 'simulated_settled'
  ) then
    raise exception 'Payout unavailable' using errcode = '42501';
  end if;
end;
$$;

revoke all on function public.queue_seller_test_payout(), public.simulate_seller_payout(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.simulate_seller_payout(uuid, uuid) to service_role;

create or replace function public.chat_activity()
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'orders', coalesce((
      select jsonb_agg(jsonb_build_object('id', o.id, 'title', l.title, 'price', o.amount_paise / 100.0,
        'seller', o.seller_id, 'buyer', o.buyer_id, 'status', o.status, 'createdAt', o.created_at, 'receivedAt', o.received_at, 'acceptedAt', o.accepted_at, 'refundStatus', o.refund_status, 'payoutStatus', p.status, 'payoutAmount', p.amount_paise / 100.0, 'paymentMethod', o.payment_method, 'paymentStarted', o.payment_started_at is not null, 'closeReason', o.close_reason, 'expiresAt', case when o.status = 'pending' and o.accepted_at is null then o.created_at + interval '24 hours' end, 'buyerName', public.order_buyer_name(o.id)) order by o.created_at desc, o.id)
      from public.orders o join public.listings l on l.id = o.listing_id
      left join public.seller_test_payouts p on p.order_id = o.id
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
