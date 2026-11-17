begin;

alter table public.order_receipt_emails drop constraint order_receipt_emails_event_check;
alter table public.order_receipt_emails add constraint order_receipt_emails_event_check
  check (event in ('receipt_confirmed', 'new_order', 'seller_accepted', 'seller_reminder'));

create or replace function public.expire_unaccepted_orders()
returns void language plpgsql set search_path = '' as $$
begin
  insert into public.order_receipt_emails (order_id, recipient_email, event)
  select o.id, u.email, 'seller_reminder'
  from public.orders o join auth.users u on u.id = o.seller_id
  where o.status = 'pending' and o.accepted_at is null and o.received_at is null
    and o.payment_started_at is null and o.created_at + interval '48 hours' <= now()
    and u.email_confirmed_at is not null and u.email is not null
  on conflict (order_id, event) do nothing;

  with expired as (
    update public.orders o set status = 'cancelled', close_reason = 'expired'
    from public.order_receipt_emails e
    where e.order_id = o.id and e.event = 'seller_reminder'
      and e.sent_at + interval '24 hours' <= now()
      and o.status = 'pending' and o.accepted_at is null and o.received_at is null
      and o.payment_started_at is null
    returning o.id, o.listing_id
  ), removed as (
    update public.listings l set reserved = false, hidden = true, removed_at = coalesce(l.removed_at, now())
    from expired e where l.id = e.listing_id and not l.sold
    returning l.id
  ), reviewed as (
    update public.listing_reports r set reviewed_at = now()
    from removed l where r.listing_id = l.id and r.reviewed_at is null
  )
  update public.notifications n set read_at = now() from expired e
  where n.order_id = e.id and n.read_at is null;

  -- Drop stale reminders before the worker can pick them up.
  delete from public.order_receipt_emails e using public.orders o
  where e.order_id = o.id and e.event = 'seller_reminder' and e.sent_at is null
    and (o.status <> 'pending' or o.accepted_at is not null or o.received_at is not null or o.payment_started_at is not null);
end;
$$;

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
  if accepted.status not in ('pending', 'paid') or (accepted.status = 'pending' and exists (
    select 1 from public.order_receipt_emails e where e.order_id = accepted.id
      and e.event = 'seller_reminder' and e.sent_at + interval '24 hours' <= now()
  )) then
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

create function public.stu_order_response_window(order_uuid uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce((
    select jsonb_build_object(
      'reminderAt', o.created_at + interval '48 hours',
      'expiresAt', e.sent_at + interval '24 hours'
    )
    from public.orders o
    left join public.order_receipt_emails e on e.order_id = o.id and e.event = 'seller_reminder'
    where o.id = order_uuid and auth.uid() in (o.buyer_id, o.seller_id)
      and o.status = 'pending' and o.accepted_at is null and o.received_at is null
      and o.payment_started_at is null
  ), '{}'::jsonb);
$$;

revoke all on function public.stu_order_response_window(uuid) from public, anon, authenticated;
grant execute on function public.stu_order_response_window(uuid) to authenticated;

create or replace function public.stu_inbox_activity()
returns jsonb language sql stable security invoker set search_path = '' as $$
  with activity as (select public.chat_activity() as state)
  select state || jsonb_build_object(
    'participants', public.inbox_participants(),
    'orders', coalesce((
      select jsonb_agg((item - 'expiresAt') || public.stu_order_response_window((item->>'id')::uuid) order by position)
      from jsonb_array_elements(state->'orders') with ordinality as orders(item, position)
    ), '[]'::jsonb)
  )
  from activity;
$$;

commit;
