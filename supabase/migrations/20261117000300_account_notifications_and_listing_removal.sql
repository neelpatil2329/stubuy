begin;

-- SMS verification is optional on existing StuBuy databases.
alter table public.stu_profiles add column if not exists phone_verified_at timestamptz;

create function public.my_profile_contact()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('name', display_name, 'college', college, 'phone', phone)
  from public.stu_profiles where user_id = auth.uid();
$$;

create function public.update_stu_profile(account_id uuid, full_name text, school text,
  phone_number text, previous_phone text, verified_change boolean)
returns jsonb language sql security invoker set search_path = '' as $$
  update public.stu_profiles
  set display_name = trim(full_name), college = trim(school), phone = phone_number,
    phone_verified_at = case when phone = phone_number then phone_verified_at
      when verified_change then now() else null end
  where user_id = account_id and phone = previous_phone
  returning jsonb_build_object('name', display_name, 'college', college, 'phone', phone);
$$;

create function public.remove_own_stu_listing(listing_uuid uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  target public.listings%rowtype;
begin
  select * into target from public.listings
  where id = listing_uuid and seller_id = auth.uid() for update;
  if not found then return false; end if;
  if target.removed_at is not null then return true; end if;
  if target.reserved or exists (
    select 1 from public.orders where listing_id = listing_uuid
      and status in ('pending', 'paid') and received_at is null
  ) then
    raise exception 'Finish or close the active order before deleting this listing' using errcode = '22023';
  end if;
  update public.listings set hidden = true, removed_at = now() where id = listing_uuid;
  update public.listing_reports set reviewed_at = now() where listing_id = listing_uuid and reviewed_at is null;
  return true;
end;
$$;

create function public.my_stu_notifications()
returns jsonb language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(recent) order by recent.id desc), '[]'::jsonb)
  from (
    select n.id, coalesce(c.id, o.id) as target,
      case when n.order_id is null then 'message' else 'order' end as kind,
      case when n.order_id is null then 'New message about '
        when n.order_accepted then 'Seller accepted your order for '
        when n.recipient_id = o.seller_id and n.created_at = o.created_at then 'New order for '
        else 'Order update for ' end || l.title as text,
      n.created_at as "createdAt", n.read_at as "readAt"
    from public.notifications n
    left join public.messages m on m.id = n.message_id
    left join public.conversations c on c.id = m.conversation_id
    left join public.orders o on o.id = n.order_id
    join public.listings l on l.id = coalesce(c.listing_id, o.listing_id)
    where n.recipient_id = auth.uid()
    order by n.id desc limit 50
  ) recent;
$$;

revoke all on function public.my_profile_contact(), public.update_stu_profile(uuid,text,text,text,text,boolean),
  public.remove_own_stu_listing(uuid), public.my_stu_notifications() from public, anon, authenticated;
grant execute on function public.my_profile_contact(), public.remove_own_stu_listing(uuid),
  public.my_stu_notifications() to authenticated;
grant execute on function public.update_stu_profile(uuid,text,text,text,text,boolean) to service_role;
grant update on public.stu_profiles to service_role;

commit;
