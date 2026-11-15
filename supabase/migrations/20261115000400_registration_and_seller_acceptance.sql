begin;

create table public.stu_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null check (char_length(trim(display_name)) between 1 and 100),
  college text not null check (char_length(trim(college)) between 1 and 100),
  phone text not null check (phone ~ '^\+[1-9][0-9]{9,14}$')
);
alter table public.stu_profiles enable row level security;
revoke all on public.stu_profiles from public, anon, authenticated;
grant select on public.stu_profiles to service_role;

create function public.my_registration()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('name', display_name, 'college', college)
  from public.stu_profiles where user_id = auth.uid();
$$;

create function public.complete_registration(full_name text, school text, phone_number text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from auth.users where id = auth.uid() and email_confirmed_at is not null and email is not null) then
    raise exception 'Verify your email first' using errcode = '42501';
  end if;
  insert into public.stu_profiles (user_id, display_name, college, phone)
    values (auth.uid(), trim(full_name), trim(school), phone_number)
    on conflict (user_id) do nothing;
  return public.my_registration();
end;
$$;

create function public.has_completed_registration()
returns boolean language sql stable security definer set search_path = '' as $$
  select public.has_verified_contact()
    and exists (select 1 from public.stu_profiles where user_id = auth.uid());
$$;

create function public.require_stu_registration()
returns trigger language plpgsql set search_path = '' as $$
begin
  if auth.uid() is not null and not public.has_completed_registration() then
    raise exception 'Complete registration first' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger stu_registered_seller before insert on public.listings
for each row execute function public.require_stu_registration();
create trigger stu_registered_buyer before insert on public.orders
for each row execute function public.require_stu_registration();

alter table public.orders add column accepted_at timestamptz;
alter table public.notifications add column order_accepted boolean not null default false;
alter table public.order_receipt_emails add column event text not null default 'receipt_confirmed'
  check (event in ('receipt_confirmed', 'new_order', 'seller_accepted'));
alter table public.order_receipt_emails add column next_attempt_at timestamptz not null default now();
create index stu_unsent_order_emails on public.order_receipt_emails (next_attempt_at) where sent_at is null;
alter table public.order_receipt_emails drop constraint order_receipt_emails_pkey;
alter table public.order_receipt_emails add primary key (order_id, event);

create function public.queue_new_order_email()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.order_receipt_emails (order_id, recipient_email, event)
    select new.id, email, 'new_order' from auth.users
    where id = new.seller_id and email_confirmed_at is not null and email is not null;
  return new;
end;
$$;
create trigger stu_new_order_email after insert on public.orders
for each row execute function public.queue_new_order_email();

create function public.accept_cloud_order(order_uuid uuid)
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
  if accepted.status not in ('pending', 'paid') then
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

create function public.order_buyer_name(order_uuid uuid)
returns text language sql stable security definer set search_path = '' as $$
  select p.display_name
  from public.orders o join public.stu_profiles p on p.user_id = o.buyer_id
  where o.id = order_uuid and auth.uid() in (o.buyer_id, o.seller_id);
$$;

revoke all on function public.my_registration(), public.complete_registration(text,text,text),
  public.has_completed_registration(), public.require_stu_registration(), public.queue_new_order_email(),
  public.accept_cloud_order(uuid), public.order_buyer_name(uuid) from public, anon, authenticated;
grant execute on function public.my_registration(), public.complete_registration(text,text,text),
  public.has_completed_registration(), public.accept_cloud_order(uuid), public.order_buyer_name(uuid) to authenticated;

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
        'seller', o.seller_id, 'buyer', o.buyer_id, 'status', o.status, 'createdAt', o.created_at, 'receivedAt', o.received_at, 'acceptedAt', o.accepted_at, 'buyerName', public.order_buyer_name(o.id)) order by o.created_at desc, o.id)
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

create or replace function public.open_listing_chat(listing uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  buyer uuid := auth.uid();
  seller uuid;
  chat uuid;
begin
  if not public.has_completed_registration() then
    raise exception 'Verified account required' using errcode = '42501';
  end if;
  select seller_id into seller from public.listings where id = listing;
  if seller is null or seller = buyer then
    raise exception 'Choose another seller’s listing' using errcode = '22023';
  end if;
  insert into public.conversations (listing_id, buyer_id, seller_id)
    values (listing, buyer, seller)
    on conflict (listing_id, buyer_id) do nothing
    returning id into chat;
  if chat is null then
    select id into chat from public.conversations where listing_id = listing and buyer_id = buyer;
  end if;
  return chat;
end;
$$;

create or replace function public.send_chat_message(chat uuid, message_body text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  sender uuid := auth.uid();
  recipient uuid;
  new_message bigint;
begin
  if not public.has_completed_registration() then
    raise exception 'Verified account required' using errcode = '42501';
  end if;
  select case when buyer_id = sender then seller_id else buyer_id end into recipient
    from public.conversations where id = chat and sender in (buyer_id, seller_id);
  if recipient is null then
    raise exception 'Conversation unavailable' using errcode = '42501';
  end if;
  insert into public.messages (conversation_id, sender_id, body)
    values (chat, sender, trim(message_body)) returning id into new_message;
  insert into public.notifications (recipient_id, message_id) values (recipient, new_message);
end;
$$;

commit;
