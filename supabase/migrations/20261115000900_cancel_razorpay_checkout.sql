begin;

create function public.get_test_payment_cancellation(order_uuid uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  target public.orders%rowtype;
begin
  if not public.has_completed_registration() then
    raise exception 'Complete registration first' using errcode = '42501';
  end if;
  select * into target from public.orders where id = order_uuid and buyer_id = auth.uid();
  if not found then
    raise exception 'Order unavailable' using errcode = '42501';
  end if;
  if target.status = 'cancelled' and target.close_reason = 'buyer_cancelled' then
    return jsonb_build_object('cancelled', true);
  end if;
  if target.status <> 'pending' or target.payment_method <> 'razorpay'
    or target.payment_started_at is null or target.received_at is not null then
    raise exception 'Order cannot be cancelled through Razorpay' using errcode = '22023';
  end if;
  return jsonb_build_object('amount', target.amount_paise);
end;
$$;

create function public.finish_test_payment_cancellation(order_uuid uuid, buyer_uuid uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  target public.orders%rowtype;
begin
  select * into target from public.orders where id = order_uuid and buyer_id = buyer_uuid for update;
  if not found then
    raise exception 'Order unavailable' using errcode = '42501';
  end if;
  if target.status = 'cancelled' and target.close_reason = 'buyer_cancelled' then return; end if;
  if target.status <> 'pending' or target.payment_method <> 'razorpay'
    or target.payment_started_at is null or target.received_at is not null then
    raise exception 'Order cannot be cancelled through Razorpay' using errcode = '22023';
  end if;
  update public.orders set status = 'cancelled', close_reason = 'buyer_cancelled' where id = target.id;
  update public.listings set reserved = false where id = target.listing_id and not sold;
  update public.notifications set read_at = now() where order_id = target.id and read_at is null;
end;
$$;

revoke all on function public.get_test_payment_cancellation(uuid), public.finish_test_payment_cancellation(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.get_test_payment_cancellation(uuid) to authenticated;
grant execute on function public.finish_test_payment_cancellation(uuid, uuid) to service_role;

commit;
