begin;

create or replace function public.inbox_participants()
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(c.id, jsonb_build_object(
    'name', p.display_name,
    'id', right(peer.account_id::text, 6),
    'key', md5(peer.account_id::text),
    'messageIds', coalesce((
      select jsonb_agg(m.id order by m.id)
      from public.messages m where m.conversation_id = c.id
    ), '[]'::jsonb)
  )), '{}'::jsonb)
  from public.conversations c
  cross join lateral (select case when c.buyer_id = auth.uid()
    then c.seller_id else c.buyer_id end as account_id) peer
  left join public.stu_profiles p on p.user_id = peer.account_id
  where auth.uid() in (c.buyer_id, c.seller_id);
$$;

commit;
