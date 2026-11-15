begin;

alter table public.stu_profiles add column phone_verified_at timestamptz;

create or replace function public.my_registration()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('name', display_name, 'college', college)
  from public.stu_profiles
  where user_id = auth.uid() and phone_verified_at is not null;
$$;

create or replace function public.has_completed_registration()
returns boolean language sql stable security definer set search_path = '' as $$
  select public.has_verified_contact() and exists (
    select 1 from public.stu_profiles where user_id = auth.uid() and phone_verified_at is not null
  );
$$;

revoke execute on function public.complete_registration(text,text,text) from public, anon, authenticated;

create function public.save_sms_verified_registration(
  account_id uuid, full_name text, school text, phone_number text
) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not exists (
    select 1 from auth.users where id = account_id and email is not null and email_confirmed_at is not null
  ) then
    raise exception 'Verify email first' using errcode = '42501';
  end if;
  insert into public.stu_profiles (user_id, display_name, college, phone, phone_verified_at)
    values (account_id, trim(full_name), trim(school), phone_number, now())
    on conflict (user_id) do update set display_name = excluded.display_name, college = excluded.college,
      phone = excluded.phone, phone_verified_at = excluded.phone_verified_at
    where public.stu_profiles.phone_verified_at is null;
  return (select jsonb_build_object('name', display_name, 'college', college)
    from public.stu_profiles where user_id = account_id);
end;
$$;

revoke all on function public.save_sms_verified_registration(uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.save_sms_verified_registration(uuid,text,text,text) to service_role;

commit;
