begin;

create index conversations_seller_id_idx on public.conversations (seller_id);
create index conversations_buyer_id_idx on public.conversations (buyer_id);
create index messages_conversation_id_idx on public.messages (conversation_id, id);
create index notifications_unread_idx on public.notifications (recipient_id, id) where read_at is null;

create function public.open_listing_chat(listing uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  buyer uuid := auth.uid();
  seller uuid;
  chat uuid;
begin
  if not public.has_verified_contact() then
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

create function public.send_chat_message(chat uuid, message_body text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  sender uuid := auth.uid();
  recipient uuid;
  new_message bigint;
begin
  if not public.has_verified_contact() then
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

create function public.read_chat_notification(notification bigint)
returns void language sql security definer set search_path = '' as $$
  update public.notifications set read_at = now()
    where id = notification and recipient_id = auth.uid() and read_at is null and message_id is not null
    and public.has_verified_contact();
$$;

create function public.chat_activity()
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'orders', '[]'::jsonb,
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
      select jsonb_agg(jsonb_build_object('id', n.id, 'target', c.id, 'kind', 'message',
        'text', 'New message about ' || l.title) order by n.id)
      from public.notifications n join public.messages m on m.id = n.message_id
      join public.conversations c on c.id = m.conversation_id
      join public.listings l on l.id = c.listing_id
      where n.read_at is null
    ), '[]'::jsonb)
  );
$$;

revoke execute on function public.open_listing_chat(uuid), public.send_chat_message(uuid,text),
  public.read_chat_notification(bigint), public.chat_activity() from public, anon;
grant execute on function public.open_listing_chat(uuid), public.send_chat_message(uuid,text),
  public.read_chat_notification(bigint), public.chat_activity() to authenticated;

commit;
