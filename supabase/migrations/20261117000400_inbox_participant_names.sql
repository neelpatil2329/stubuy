begin;

create function public.inbox_participants()
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(c.id, jsonb_build_object(
    'name', p.display_name, 'id', right(other.account_id::text, 6)
  )), '{}'::jsonb)
  from public.conversations c
  cross join lateral (select case when c.buyer_id = auth.uid()
    then c.seller_id else c.buyer_id end as account_id) other
  left join public.stu_profiles p on p.user_id = other.account_id
  where auth.uid() in (c.buyer_id, c.seller_id);
$$;

create function public.stu_inbox_activity()
returns jsonb language sql stable security invoker set search_path = '' as $$
  select public.chat_activity() || jsonb_build_object('participants', public.inbox_participants());
$$;

revoke all on function public.inbox_participants(), public.stu_inbox_activity() from public, anon, authenticated;
grant execute on function public.inbox_participants(), public.stu_inbox_activity() to authenticated;

commit;
