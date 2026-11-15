-- Initial schema for a new StuBuy project. Auth identities are managed by Supabase.
create table public.listings (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references auth.users(id),
  title text not null check (char_length(trim(title)) between 1 and 80),
  description text not null check (char_length(trim(description)) between 1 and 1000),
  college text not null check (char_length(trim(college)) between 1 and 100),
  category text not null check (category in ('Electronics', 'Stationery', 'Clothes', 'Books', 'Other')),
  price_paise bigint not null check (price_paise between 0 and 1000000000),
  created_at timestamptz not null default now()
);

create table public.listing_photos (
  listing_id uuid not null references public.listings(id) on delete cascade,
  position smallint not null check (position between 1 and 4),
  object_path text not null unique,
  primary key (listing_id, position)
);

create table public.orders (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid not null references public.listings(id),
  buyer_id uuid not null references auth.users(id),
  seller_id uuid not null references auth.users(id),
  amount_paise bigint not null check (amount_paise >= 0),
  status text not null check (status in ('pending', 'paid', 'cancelled', 'refunded')),
  created_at timestamptz not null default now(),
  check (buyer_id <> seller_id)
);
create unique index orders_active_listing on public.orders (listing_id)
  where status in ('pending', 'paid');

create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid not null references public.listings(id),
  buyer_id uuid not null references auth.users(id),
  seller_id uuid not null references auth.users(id),
  check (buyer_id <> seller_id),
  unique (listing_id, buyer_id)
);

create table public.messages (
  id bigint generated always as identity primary key,
  conversation_id uuid not null references public.conversations(id),
  sender_id uuid not null references auth.users(id),
  body text not null check (char_length(trim(body)) between 1 and 500),
  created_at timestamptz not null default now()
);

create table public.notifications (
  id bigint generated always as identity primary key,
  recipient_id uuid not null references auth.users(id),
  order_id uuid references public.orders(id),
  message_id bigint references public.messages(id),
  read_at timestamptz,
  created_at timestamptz not null default now(),
  check (num_nonnulls(order_id, message_id) = 1)
);

alter table public.listings enable row level security;
alter table public.listing_photos enable row level security;
alter table public.orders enable row level security;
alter table public.conversations enable row level security;
alter table public.messages enable row level security;
alter table public.notifications enable row level security;

revoke all on public.listings, public.listing_photos, public.orders,
  public.conversations, public.messages, public.notifications from public, anon, authenticated;
grant select on public.listings, public.listing_photos to anon, authenticated;
grant select on public.orders, public.conversations, public.messages, public.notifications to authenticated;
grant select, insert, update, delete on public.listings, public.listing_photos, public.orders,
  public.conversations, public.messages, public.notifications to service_role;
grant usage on sequence public.messages_id_seq, public.notifications_id_seq to service_role;

create policy "Browse listings" on public.listings for select to anon, authenticated using (true);
create policy "Browse photos" on public.listing_photos for select to anon, authenticated using (true);
create policy "Order participants can read" on public.orders for select to authenticated
  using ((select auth.uid()) in (buyer_id, seller_id));
create policy "Conversation participants can read" on public.conversations for select to authenticated
  using ((select auth.uid()) in (buyer_id, seller_id));
create policy "Conversation participants can read messages" on public.messages for select to authenticated
  using (exists (
    select 1 from public.conversations c
    where c.id = conversation_id and (select auth.uid()) in (c.buyer_id, c.seller_id)
  ));
create policy "Recipient can read notifications" on public.notifications for select to authenticated
  using (recipient_id = (select auth.uid()));
